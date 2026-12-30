// 本次改动：反馈 7502 —— 补未选地域/空值回归守卫，确保不会把 undefined 喂给 CLI 的默认地域提问。
// 本次改动：反馈 5720:17253 —— 授权超时的人话不被随后 CLI 进程 close 的原始输出覆盖，补回归守卫。
// 2026-12-17：主账号浏览器授权替换建子账号 + 抄 AccessKey 的回归守卫。
// 钉住：授权链接只从 CLI 输出抓、状态机推进、错误脱敏、版本门槛、取消清状态、白名单放行。
// 2026-12-18：错误串超长时保尾、脱敏不松，末尾真正报错不被开头日志截掉。
// 2026-12-19：版本探测超时 kill 与真没装分开，冷启动慢不再误判成未安装。
// 2026-12-19：请求体语法错直接 400，不把 PowerShell 掉引号的空 action 误当 start。
// 本次改动：需求变更（用户拍板抬高门槛，反馈 9229） —— 门槛改 3.7.0，拒绝文案由 MIN_VERSION 派生。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const childProcess = require('node:child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-oauth-'));
process.env.DSH_HOME = HOME;
const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const readRepo = (...parts) => fs.readFileSync(path.join(ROOT, '..', ...parts), 'utf8');

const SIGNIN = 'https://signin.aliyun.com/oauth2/v1/auth?client_id=abc&code_challenge=xyz&state=s1';

/** 假子进程：stdout/stderr 可写，close 可触发，kill 记次数。 */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {} };
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => { child.killed = true; child.exitCode = 1; child.emit('close', 1); };
  return child;
}

async function load() {
  return import('../lib/agent/aliyun-oauth.js');
}

test('授权链接只从 CLI 输出抓，其它文本不认', async () => {
  const m = await load();
  assert.equal(m.signInUrlFrom(`Configure profile...\nPlease open: ${SIGNIN}\n`), SIGNIN);
  assert.equal(m.signInUrlFrom('nothing here'), '');
  // 页面传来的地址不能当授权链接用：函数只认固定域名路径。
  assert.equal(m.signInUrlFrom('https://evil.example/oauth2/v1/auth?x=1'), '');
});

test('错误串脱敏：链接、AccessKey、令牌、私钥都不落地', async () => {
  const m = await load();
  const dirty = `fail ${SIGNIN} key LTAI5tABCDEFGH tok ${'a'.repeat(40)} -----BEGIN RSA PRIVATE KEY-----\nxx\n-----END RSA PRIVATE KEY-----`;
  const clean = m.sanitize(dirty);
  assert.ok(!clean.includes(SIGNIN));
  assert.ok(!clean.includes('LTAI5tABCDEFGH'));
  assert.ok(!clean.includes('a'.repeat(40)));
  assert.ok(!clean.includes('PRIVATE KEY'));
});

test('错误串超长时保留尾部真正报错，长度不超 300，脱敏仍生效', async () => {
  const m = await load();
  // 前面垫普通日志噪声：用非十六进制字符，避免被令牌规则整段吃掉而缩短输入。
  const dirty = '日志'.repeat(350)
    + ` ${SIGNIN} LTAI5tABCDEFGH ${'a'.repeat(40)} `
    + '-----BEGIN RSA PRIVATE KEY-----\nxx\n-----END RSA PRIVATE KEY-----'
    + ' The profile could not be saved: Access is denied.';
  const clean = m.sanitize(dirty);
  assert.ok(clean.includes('Access is denied'), '真正报错在末尾，不能被开头的日志挤掉');
  assert.ok(clean.length <= 300, '回给页面的 detail 仍不超 300 字');
  assert.ok(!clean.includes(SIGNIN), '授权链接不能落地');
  assert.ok(!clean.includes('LTAI5tABCDEFGH'), 'AccessKey 不能落地');
  assert.ok(!clean.includes('a'.repeat(40)), '令牌不能落地');
  assert.ok(!clean.includes('PRIVATE KEY'), '私钥不能落地');
});

test('版本门槛 3.7.0，低于就拒、高于就过；拒绝文案由 MIN_VERSION 派生（需求变更：用户拍板抬高门槛，反馈 9229）', async () => {
  const m = await load();
  assert.equal(m.versionAtLeast('3.6.9'), false);
  assert.equal(m.versionAtLeast('3.7.0'), true);
  assert.equal(m.versionAtLeast('3.9.1'), true);
  assert.equal(m.versionAtLeast('garbage'), false);
  assert.deepEqual(m.MIN_VERSION, [3, 7, 0]);
  const rejected = await m.start({
    execFn: (_bin, _args, _opts, cb) => cb(null, 'Alibaba Cloud CLI 3.3.23\n', ''),
    spawnFn: () => { throw new Error('低版本不该拉起授权进程'); },
  });
  assert.equal(rejected.status, 'error');
  assert.match(rejected.detail, /3\.3\.23/);
  assert.match(rejected.detail, new RegExp(m.MIN_VERSION.join('\\.')));
  m.cancel();
});

test('版本探测超时被 kill 会重试，后续拿到版本就正常授权', async () => {
  const m = await load();
  m.cancel();
  const child = fakeChild();
  let spawns = 0;
  const calls = [];
  const exec = (bin, args, opts, cb) => {
    calls.push({ bin, args, opts });
    if (calls.length === 1) {
      return cb(Object.assign(new Error('Command timed out'), { killed: true, code: 'ETIMEDOUT' }), '', '');
    }
    cb(null, 'Alibaba Cloud CLI 3.7.0\n', '');
  };
  const started = await m.start({ spawnFn: () => { spawns += 1; return child; }, execFn: exec, openFn: () => {} });
  assert.equal(calls.length, 2, '第一次超时后必须重试一次，不能直接判没装');
  assert.ok(calls.every((call) => call.args[0] === 'version' && call.opts.timeout > 8000), '探测仍是 version，且超时上限已放宽');
  assert.equal(spawns, 1, '重试拿到版本后正常拉起授权进程');
  assert.equal(started.status, 'starting');
  m.cancel();
});

test('版本探测连续超时只给可重试提示，不判未安装', async () => {
  const m = await load();
  m.cancel();
  let spawns = 0;
  let calls = 0;
  const exec = (bin, args, opts, cb) => {
    calls += 1;
    cb(Object.assign(new Error('Command timed out'), { killed: true }), '', '');
  };
  const state = await m.start({ spawnFn: () => { spawns += 1; return fakeChild(); }, execFn: exec, openFn: () => {} });
  assert.equal(calls, 2, '只重试一次，不无限探测');
  assert.equal(state.status, 'idle', '超时不是没装，状态要能重试');
  assert.match(state.detail, /启动较慢/);
  assert.equal(spawns, 0, '读不到版本不该拉起授权进程');
  m.cancel();
});

test('CLI 真没装（ENOENT）仍报没装好，不被超时分支吞掉', async () => {
  const m = await load();
  m.cancel();
  let spawns = 0;
  let calls = 0;
  const exec = (bin, args, opts, cb) => {
    calls += 1;
    cb(Object.assign(new Error('spawn aliyun ENOENT'), { code: 'ENOENT' }), '', '');
  };
  const state = await m.start({ spawnFn: () => { spawns += 1; return fakeChild(); }, execFn: exec, openFn: () => {} });
  assert.equal(calls, 1, '真没装不该重试猜版本');
  assert.equal(state.status, 'error');
  assert.match(state.detail, /还没装好阿里云 CLI/);
  assert.equal(spawns, 0);
});

test('CLI 一次返回版本号就识别，不额外重试', async () => {
  const m = await load();
  m.cancel();
  let calls = 0;
  let spawns = 0;
  const exec = (bin, args, opts, cb) => { calls += 1; cb(null, '3.7.0', ''); };
  const started = await m.start({ spawnFn: () => { spawns += 1; return fakeChild(); }, execFn: exec, openFn: () => {} });
  assert.equal(calls, 1, '直接拿到版本就不该重试');
  assert.equal(spawns, 1);
  assert.equal(started.status, 'starting');
  m.cancel();
});

test('start 抓到链接后进入 awaiting-auth，CLI 成功退出转 done', async () => {
  const m = await load();
  const child = fakeChild();
  const exec = (bin, args, opts, cb) => cb(null, 'Alibaba Cloud CLI 3.7.0\n', '');
  const spawn = () => child;
  const first = await m.start({ spawnFn: spawn, execFn: exec, openFn: () => {} });
  assert.equal(first.status, 'starting', '刚拉起 CLI 还没输出链接');
  child.stdout.emit('data', `Open this link:\n${SIGNIN}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(m.oauthState().status, 'awaiting-auth');
  assert.equal(m.oauthState().signInUrl, SIGNIN);
  child.emit('close', 0);
  assert.equal(m.oauthState().status, 'done');
  assert.equal(m.oauthState().signInUrl, '');
});

test('awaiting 时重复 start 不重启（幂等），不重复弹浏览器', async () => {
  const m = await load();
  m.cancel();
  const child = fakeChild();
  let spawns = 0;
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  const spawn = () => { spawns += 1; return child; };
  await m.start({ spawnFn: spawn, execFn: exec, openFn: () => {} });
  assert.equal(spawns, 1, '第一次要起一个进程');
  child.stdout.emit('data', `Open: ${SIGNIN}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(m.oauthState().status, 'awaiting-auth');
  await m.start({ spawnFn: spawn, execFn: exec, openFn: () => {} });
  assert.equal(spawns, 1, '等待授权中再点开始，不该新起一个进程');
  m.cancel();
  assert.equal(m.oauthState().status, 'idle');
});

test('默认浏览器模式 + 按提示分阶段喂 stdin（不一次性塞三行）', async () => {
  const m = await load();
  m.cancel();
  let spawnArgs = null;
  let written = '';
  const child = fakeChild();
  child.stdin = { write(text) { written += text; } };
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  await m.start({
    spawnFn: (bin, args) => { spawnArgs = args; return child; },
    execFn: exec, openFn: () => {},
  });
  assert.ok(!spawnArgs.includes('--no-browser'), '默认浏览器模式，用户只登录点同意、不复制链接');
  assert.equal(written, '', '授权链接还没出、站点还没问时什么都不喂');

  // 按 CLI 输出顺序逐阶段喂：站点 → 授权链接 → 地域 → 语言。
  child.stdout.emit('data', 'OAuth Site Type (CN: 0 or INTL: 1, default: CN): ');
  await new Promise((r) => setImmediate(r));
  assert.equal(written, '0\n', '站点提示出现才喂中国站');

  child.stdout.emit('data', `Please open: ${SIGNIN}\n`);
  await new Promise((r) => setImmediate(r));
  assert.equal(written, '0\n', '授权链接出现时不该提前喂地域/语言');

  child.stdout.emit('data', 'Default Region Id [cn-chengdu]: ');
  await new Promise((r) => setImmediate(r));
  child.stdout.emit('data', 'Default Language [zh|en] en: ');
  await new Promise((r) => setImmediate(r));
  assert.equal(written, '0\ncn-chengdu\nzh\n', '地域/语言按各自提示逐行喂，不能一次性塞');

  m.cancel();
});

test('授权链接只由 CLI 默认浏览器模式打开，后端不再代开第二个页', async () => {
  const source = read('lib', 'agent', 'aliyun-oauth.js');
  assert.doesNotMatch(source, /openInBrowser|openFn/, '后端不再调系统命令打开授权页');
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /重新打开授权页/, '浏览器没弹出来时页面仍有手动入口');
});

// 需求变更（2026-12-19，反馈 5537）：默认浏览器模式仍不要求用户贴链接；但无浏览器宿主
// 必须能贴回回调地址，所以重新提供 submitCallback 接口，且 CLI 的 stdin 仍不需要喂链接。
test('默认模式不喂回调链接；无浏览器宿主的贴回接口单独提供', async () => {
  const m = await load();
  m.cancel();
  const child = fakeChild();
  let written = '';
  child.stdin = { write(text) { written += text; } };
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  await m.start({ spawnFn: () => child, execFn: exec, openFn: () => {} });
  child.stdout.emit('data', `Please open: ${SIGNIN}\n`);
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof m.submitCallback, 'function', '无浏览器宿主靠贴回回调地址完成授权');
  assert.equal(written, '', '不需要把回调链接喂给 CLI');
  m.cancel();
});

test('陈旧 awaiting 状态（进程已没、心跳过期）能重启，不死锁在等待授权', async () => {
  const m = await load();
  // 造一份「上次停在 awaiting-auth、但没有活进程」的残留状态，心跳写旧。
  const statePath = path.join(HOME, 'mobile-oauth-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ status: 'awaiting-auth', signInUrl: 'https://signin.aliyun.com/oauth2/v1/auth?x=1', detail: '', generation: 3, updatedAt: Date.now() }));
  fs.writeFileSync(path.join(HOME, 'mobile-oauth-heartbeat'), String(Date.now() - 5 * 60_000));
  const child = fakeChild();
  let spawns = 0;
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  const started = await m.start({ spawnFn: () => { spawns += 1; return child; }, execFn: exec, openFn: () => {} });
  assert.equal(spawns, 1, '陈旧 awaiting 必须重新拉起进程');
  assert.equal(started.status, 'starting');
  assert.equal(started.generation, 4, '代次要递增');
  m.cancel();
});

test('GET 认领陈旧态：进程已没、心跳过期的 awaiting 转 error，页面才有重新授权入口', async () => {
  const m = await load();
  fs.writeFileSync(path.join(HOME, 'mobile-oauth-state.json'), JSON.stringify({ status: 'awaiting-auth', signInUrl: 'https://signin.aliyun.com/oauth2/v1/auth?x=1', detail: '', generation: 9, updatedAt: Date.now() }));
  fs.writeFileSync(path.join(HOME, 'mobile-oauth-heartbeat'), String(Date.now() - 5 * 60_000));
  const after = m.staleIfNeeded();
  assert.equal(after.status, 'error', '陈旧 awaiting 必须转 error，否则前端恢复后无限轮询卡死');
  assert.match(after.detail, /重新授权/);
  assert.equal(after.signInUrl, '');
  m.cancel();
});

test('GET 不误伤仍活着的授权：心跳新鲜时 awaiting 保持', async () => {
  const m = await load();
  fs.writeFileSync(path.join(HOME, 'mobile-oauth-state.json'), JSON.stringify({ status: 'awaiting-auth', signInUrl: 'https://signin.aliyun.com/oauth2/v1/auth?x=1', detail: '', generation: 10, updatedAt: Date.now() }));
  fs.writeFileSync(path.join(HOME, 'mobile-oauth-heartbeat'), String(Date.now()));
  const after = m.staleIfNeeded();
  assert.equal(after.status, 'awaiting-auth', '心跳新鲜不能误转 error');
  m.cancel();
});

test('旧代迟到的 close 回调不覆盖新一代授权状态（代次保护）', async () => {
  const m = await load();
  m.cancel();
  const old = fakeChild();
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  await m.start({ spawnFn: () => old, execFn: exec, openFn: () => {} });
  const gen1 = m.oauthState().generation;
  // 重新授权：reset 起新一代
  m.cancel();
  const freshChild = fakeChild();
  await m.start({ spawnFn: () => freshChild, execFn: exec, openFn: () => {} });
  const gen2 = m.oauthState().generation;
  assert.ok(gen2 > gen1);
  // 旧进程此刻才吐出成功退出——它已经过期，不能把新状态写成 done。
  old.emit('close', 0);
  assert.notEqual(m.oauthState().status, 'done', '旧代 close 不得污染新代');
  m.cancel();
});

test('授权超时后 CLI 才 close，最终 detail 仍是超时人话，不被原始输出覆盖', async () => {
  const m = await load();
  m.cancel();
  const child = fakeChild();
  let killed = 0;
  // 真实进程被 kill 后 close 是稍后才到；这里手动控制时序，复现超时人话先落地、close 后到。
  child.kill = () => { killed += 1; };
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  await m.start({ spawnFn: () => child, execFn: exec, timeoutMs: 20 });

  // 超时前 CLI 已吐了大段日志，尾部正是反馈里被截断的那种英文原文。
  child.stdout.emit('data', 'Process: OAuth authorize / SignIn url: https://signin.aliyun.com/oauth2/v1/auth?client_id=abc\n'.repeat(12));
  await new Promise((resolve) => setTimeout(resolve, 60));
  const timeoutDetail = '等待浏览器授权超时（5 分钟），请点重新授权再试一次。';
  assert.equal(killed, 1, '超时要杀掉卡住的 CLI 进程');
  assert.equal(m.oauthState().status, 'error');
  assert.equal(m.oauthState().detail, timeoutDetail, '超时人话必须先落地');

  // 被 kill 的进程随后才触发 close：原始输出不能再覆盖已经落地的超时人话。
  child.emit('close', null);
  assert.equal(m.oauthState().status, 'error');
  assert.equal(m.oauthState().detail, timeoutDetail, '迟到的 close 不得覆盖超时人话');
  assert.ok(!m.oauthState().detail.includes('OAuth authorize'), 'CLI 原文不能露给页面');
  m.cancel();
});

test('CLI 版本太低回错误态、不拉起进程', async () => {
  const m = await load();
  m.cancel();
  let spawns = 0;
  const exec = (bin, args, opts, cb) => cb(null, '3.1.0', '');
  const start = await m.start({ spawnFn: () => { spawns += 1; return fakeChild(); }, execFn: exec, openFn: () => {} });
  assert.equal(start.status, 'error');
  assert.match(start.detail, /3\.1\.0/);
  assert.equal(spawns, 0, '版本不够不该起进程');
});

/** 路由测试专用：编译独立模块，版本探测固定回没装，绝不让坏请求真拉起 CLI。 */
function loadOAuthForRoute() {
  const originalExec = childProcess.execFile;
  const originalSpawn = childProcess.spawn;
  childProcess.execFile = (_bin, _args, _opts, cb) => cb(Object.assign(new Error('no aliyun cli'), { code: 'ENOENT' }), '', '');
  childProcess.spawn = () => { throw new Error('不该拉起 CLI'); };
  try {
    const filename = path.join(__dirname, '..', 'lib', 'agent', 'aliyun-oauth.js');
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    mod._compile(fs.readFileSync(filename, 'utf8'), filename);
    return mod.exports;
  } finally {
    childProcess.execFile = originalExec;
    childProcess.spawn = originalSpawn;
  }
}

function jsonRequest(raw) {
  const req = new EventEmitter();
  req.method = 'POST';
  process.nextTick(() => {
    req.emit('data', Buffer.from(raw));
    req.emit('end');
  });
  return req;
}

function response() {
  return {
    status: 0,
    payload: null,
    writeHead(status) { this.status = status; },
    end(raw) { this.payload = JSON.parse(String(raw)); },
  };
}

function mountOAuth(mod) {
  let handler = null;
  const sent = [];
  mod.registerAgentOAuthRoutes({
    registerRoute: (entry) => { handler = entry.handler; },
    localOnly: (_methods, fn) => fn,
    readJson: async () => { throw new Error('路由不该再读已解开的请求体'); },
    sendJson: (_res, status, payload) => { sent.push({ status, payload }); },
  });
  return { handler, sent };
}

test('授权口：请求体语法错回 400，不把掉引号的请求当 start', async () => {
  const mod = loadOAuthForRoute();
  mod.cancel();
  const statePath = path.join(HOME, 'mobile-oauth-state.json');
  const before = fs.readFileSync(statePath, 'utf8');
  const { handler, sent } = mountOAuth(mod);

  await handler(jsonRequest('{"action" start}'), response());

  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 400);
  assert.equal(sent[0].payload.ok, false);
  assert.match(sent[0].payload.error.message, /合法 JSON/);
  assert.equal(fs.readFileSync(statePath, 'utf8'), before, '语法错不能拉起 OAuth 改状态');
});

test('授权口：信封守卫解出的 rawBody 语法错同样回 400', async () => {
  const mod = loadOAuthForRoute();
  mod.cancel();
  const statePath = path.join(HOME, 'mobile-oauth-state.json');
  const before = fs.readFileSync(statePath, 'utf8');
  const { handler, sent } = mountOAuth(mod);

  await handler({ method: 'POST', rawBody: Buffer.from('{"action" cancel}') }, response());

  assert.equal(sent[0].status, 400);
  assert.equal(sent[0].payload.ok, false);
  assert.equal(fs.readFileSync(statePath, 'utf8'), before, 'rawBody 语法错也不能改状态');
});

test('授权口：合法空对象与空体仍走 start，不当坏请求', async () => {
  const mod = loadOAuthForRoute();
  for (const raw of ['{}', '']) {
    mod.cancel();
    const { handler, sent } = mountOAuth(mod);
    await handler(jsonRequest(raw), response());
    assert.equal(sent.length, 1);
    assert.equal(sent[0].status, 200, `请求体 ${JSON.stringify(raw)} 应走 start`);
    assert.equal(sent[0].payload.ok, true);
    assert.equal(sent[0].payload.state.status, 'error', '版本探测固定回没装，start 才会落这个状态');
    assert.match(sent[0].payload.state.detail, /还没装好阿里云 CLI/);
  }
});

test('授权口：协议 v2 已解开的 req.body 对象照旧生效，不再读流', async () => {
  const mod = loadOAuthForRoute();
  const before = mod.oauthState();
  const { handler, sent } = mountOAuth(mod);

  await handler({ method: 'POST', body: { action: 'cancel' } }, response());

  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].payload.state.status, 'idle');
  assert.ok(sent[0].payload.state.generation > before.generation, 'req.body 的 cancel 必须真生效');
});

test('本机路由匿名 + localOnly，白名单口含新路径', () => {
  const cp = read('lib', 'agent', 'aliyun-oauth.js');
  assert.match(cp, /path: '\/api\/relay\/agent\/aliyun-oauth'/, '新口路径固定');
  assert.match(cp, /auth: 'anonymous'/, '宿主层匿名');
  assert.match(cp, /localOnly\(\['GET', 'POST'\]/, '本机可读可写');
  const lan = read('lib', 'relay', 'lan-proxy.js');
  assert.match(lan, /'\/api\/relay\/agent\/aliyun-oauth'/, '浏览器从同网打开这一页要能调授权口');
  const mount = read('lib', 'agent', 'mount-all.js');
  assert.match(mount, /registerAgentOAuthRoutes/, '授权路由要挂到本机 agent');
});

test('需求变更：前端不再建子账号/抄 AK，改用浏览器授权；文档同步', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /\/api\/relay\/agent\/aliyun-oauth/, '第 4 步调授权口');
  assert.match(page, /awaiting-auth/, '页面认等待授权态');
  assert.doesNotMatch(page, /AccessKey ID/, '不再让填 AccessKey');
  assert.doesNotMatch(page, /删除临时子账号/, '完成页不再引导删子账号');
  assert.match(page, /\(oauth\?\.status === 'error' \|\| oauth\?\.status === 'done'\)/, '授权完成后仍保留重新授权入口，凭证失效不会卡死');
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.match(guide, /主账号浏览器授权/);
  assert.match(guide, /权限范围比原来的临时子账号大/, '主账号授权的权限取舍要留痕');
  assert.doesNotMatch(guide, /临时 RAM 子账号在网页完成页引导用户自己删除/);
  // 根仓 docs 副本只有私有仓检出才有；公开仓独立检出时跳过这条跨仓对账。
  const copyPath = path.join(ROOT, '..', 'docs', 'aliyun-cn-1g-frp-guide.md');
  if (fs.existsSync(copyPath)) {
    const copy = readRepo('docs', 'aliyun-cn-1g-frp-guide.md');
    // 两份 guide 正文必须一致（docs 版只多一行读者说明）。
    assert.ok(copy.includes(guide.trim()), 'docs 副本正文要与随包版逐字一致');
  }
});

// 2026-12-19：反馈 5537 —— 无浏览器宿主靠「贴回回调地址」完成授权。
const CALLBACK_URL = 'http://127.0.0.1:12345/cli/callback?code=secret-code&state=s1';

test('回调地址只认本机回环 12345 端口，其它地址一律不收', async () => {
  const m = await load();
  assert.equal(m.callbackTarget(CALLBACK_URL), CALLBACK_URL);
  assert.equal(m.callbackTarget('http://localhost:12345/x?code=1'), 'http://127.0.0.1:12345/x?code=1', 'CLI 只听 IPv4，localhost 统一改写');
  assert.equal(m.callbackTarget('http://[::1]:12345/x?code=1'), 'http://127.0.0.1:12345/x?code=1', 'IPv6 回环也归一到 CLI 实际监听的地址');
  assert.equal(m.callbackTarget(`http://127.0.0.1:12345/${'x'.repeat(5000)}`), null, '超长地址不收');
  assert.equal(m.callbackTarget(`${CALLBACK_URL}#frag`), CALLBACK_URL, '片段不影响转交');
  assert.equal(m.callbackTarget(`${CALLBACK_URL}\nhttp://evil.example/`), null, '带换行不能多喂一行给 CLI');
  for (const bad of [
    'https://127.0.0.1:12345/x',
    'http://127.0.0.1:8080/x',
    'http://evil.example:12345/x',
    'http://user:pass@127.0.0.1:12345/x',
    'http://0.0.0.0:12345/x',
    'not a url',
    '',
  ]) assert.equal(m.callbackTarget(bad), null, `不该接受：${bad}`);
});

test('没在等授权时拒绝回调，已收回调后会交给本机并等状态推进', async () => {
  const m = await load();
  m.cancel();
  const idle = await m.submitCallback(CALLBACK_URL, { fetchFn: async () => ({ ok: true, status: 200 }), waitMs: 0 });
  assert.equal(idle.ok, false);
  assert.match(idle.message, /没有在等授权/);

  const child = fakeChild();
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  await m.start({ spawnFn: () => child, execFn: exec, openFn: () => {} });
  child.stdout.emit('data', `Open: ${SIGNIN}\n`);
  await new Promise((r) => setImmediate(r));
  assert.equal(m.oauthState().status, 'awaiting-auth');

  let fetched = '';
  const done = await m.submitCallback(CALLBACK_URL, {
    fetchFn: async (url) => { fetched = url; return { ok: true, status: 200 }; },
    waitMs: 0,
  });
  assert.equal(done.ok, true);
  assert.equal(fetched, CALLBACK_URL, '只能请求校验过的本机回调地址');
  const stateText = fs.readFileSync(path.join(HOME, 'mobile-oauth-state.json'), 'utf8');
  assert.ok(!stateText.includes('secret-code'), '授权码只转交，不写进状态文件');
  m.cancel();
});

test('手机授权用 --no-browser：电脑不弹浏览器，回调直接喂给 CLI', async () => {
  const m = await load();
  m.cancel();
  let spawnArgs = [];
  let written = '';
  const child = fakeChild();
  child.stdin = { write(text) { written += text; } };
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  await m.start({
    spawnFn: (bin, args) => { spawnArgs = args; return child; },
    execFn: exec,
    noBrowser: true,
  });
  assert.ok(spawnArgs.includes('--no-browser'), '手机自己打开授权页，CLI 不再开电脑浏览器');
  child.stdout.emit('data', `Open: ${SIGNIN}\n`);
  await new Promise((r) => setImmediate(r));
  assert.equal(m.oauthState().status, 'awaiting-auth');

  let fetched = false;
  const result = await m.submitCallback(CALLBACK_URL, {
    fetchFn: async () => { fetched = true; return { ok: true, status: 200 }; },
    waitMs: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(fetched, false, '--no-browser 模式没有本机回调口，不该再去请求');
  assert.equal(written, `${CALLBACK_URL}\n`, '回调地址要整行喂给 CLI 的 stdin');
  m.cancel();
});

test('本机授权服务报错时如实回给页面，不假装成功', async () => {
  const m = await load();
  m.cancel();
  const child = fakeChild();
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  await m.start({ spawnFn: () => child, execFn: exec, openFn: () => {} });
  child.stdout.emit('data', `Open: ${SIGNIN}\n`);
  await new Promise((r) => setImmediate(r));
  const failed = await m.submitCallback(CALLBACK_URL, {
    fetchFn: async () => ({ ok: false, status: 502 }),
    waitMs: 0,
  });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /HTTP 502/);
  m.cancel();
});

test('授权口接 callback 动作，坏地址 400、不认识的 action 仍 400', async () => {
  const m = await load();
  m.cancel();
  let handler = null;
  m.registerAgentOAuthRoutes({
    registerRoute: (route) => { handler = route.handler; },
    localOnly: (methods, fn) => fn,
    sendJson: (res, status, payload) => { res.status = status; res.payload = payload; },
    readJson: async () => ({}),
  });
  const call = async (body) => {
    const res = {};
    await handler({ method: 'POST', body }, res);
    return res;
  };
  const bad = await call({ action: 'callback', callbackUrl: 'http://example.com:12345/x' });
  assert.equal(bad.status, 400);
  assert.equal(bad.payload.error.code, 'bad-callback');
  const unknown = await call({ action: 'explode' });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.payload.error.code, 'bad-request');
});

test('页面给无浏览器宿主留了贴回调地址的入口，文案不承诺自动打开', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /action: 'callback'/, '第 4 步能提交回调地址');
  assert.match(page, /callbackUrl/, '输入框绑定回调地址');
  assert.match(page, /http:\/\/127\.0\.0\.1:12345/, '提示要贴本机回调地址');
  assert.doesNotMatch(page, /完成后这台电脑会自动拿到凭证，不用你复制任何链接/, '无浏览器场景要如实说明');
});

// 2026-12-21：反馈 6127 —— 本机回环回调端口被系统排除/占用时，桌面要能自动切 --no-browser 走贴回回调。
/** 路由测试专用：编译独立模块，版本探测固定回版本，spawn 交给用例，用来验证 noBrowser 真透传到 CLI。 */
function loadOAuthForRouteWithSpawn(spawnFn, version = '3.7.1') {
  const originalExec = childProcess.execFile;
  const originalSpawn = childProcess.spawn;
  childProcess.execFile = (_bin, _args, _opts, cb) => cb(null, `Alibaba Cloud CLI ${version}\n`, '');
  childProcess.spawn = spawnFn;
  try {
    const filename = path.join(__dirname, '..', 'lib', 'agent', 'aliyun-oauth.js');
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    mod._compile(fs.readFileSync(filename, 'utf8'), filename);
    return mod.exports;
  } finally {
    childProcess.execFile = originalExec;
    childProcess.spawn = originalSpawn;
  }
}

test('授权口：start 带 noBrowser 才给 CLI 加 --no-browser，默认仍走浏览器模式', async () => {
  for (const [body, wantNoBrowser] of [
    [{ action: 'start', noBrowser: true }, true],
    [{ action: 'start' }, false],
  ]) {
    const child = fakeChild();
    let spawnArgs = null;
    const mod = loadOAuthForRouteWithSpawn((_bin, args) => { spawnArgs = args; return child; });
    mod.cancel();
    const { handler, sent } = mountOAuth(mod);
    try {
      await handler({ method: 'POST', body }, response());

      assert.equal(sent.length, 1);
      assert.equal(sent[0].status, 200, 'start 仍正常返回');
      assert.equal(sent[0].payload.ok, true);
      assert.equal(sent[0].payload.state.status, 'starting');
      assert.ok(Array.isArray(spawnArgs), '路由确实拉起了 CLI');
      assert.equal(spawnArgs.includes('--no-browser'), wantNoBrowser,
        wantNoBrowser ? 'noBrowser 必须透传到 CLI 参数' : '默认不能悄悄切成无浏览器模式');
    } finally {
      mod.cancel();
    }
  }
});

test('页面：只按本机回调端口 signature 自动切模式，并把贴回回调入口放到当前页', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /no available OAuth callback port/i, '只窄匹配 CLI 的端口错误原文');
  assert.match(page, /\{ action: 'start', noBrowser \}/, 'start 把 noBrowser 交给本机路由');
  assert.match(page, /oauth\?\.status === 'awaiting-auth' \|\| noBrowserFallback/, '贴回回调输入框不再只在 awaiting-auth 显示');
});

test('未选地域不把 undefined 喂给 CLI 默认地域，已选地域照旧使用', async () => {
  const m = await load();
  m.cancel();
  const setupFile = path.join(HOME, 'mobile-setup-state.json');
  const hadSetup = fs.existsSync(setupFile);
  const before = hadSetup ? fs.readFileSync(setupFile, 'utf8') : '';
  const exec = (bin, args, opts, cb) => cb(null, '3.7.0', '');
  try {
    for (const [setup, expected] of [
      [{ step: 4 }, 'cn-chengdu\n'],
      [{ step: 4, region: null }, 'cn-chengdu\n'],
      [{ step: 4, region: '' }, 'cn-chengdu\n'],
      [{ step: 4, region: 123 }, 'cn-chengdu\n'],
      [{ step: 4, region: 'cn-shanghai' }, 'cn-shanghai\n'],
    ]) {
      fs.writeFileSync(setupFile, JSON.stringify(setup));
      let written = '';
      const child = fakeChild();
      child.stdin = { write(text) { written += text; } };
      await m.start({ spawnFn: () => child, execFn: exec, openFn: () => {} });
      child.stdout.emit('data', `Please open: ${SIGNIN}\n`);
      await new Promise((r) => setImmediate(r));
      child.stdout.emit('data', 'Default Region Id [cn-chengdu]: ');
      await new Promise((r) => setImmediate(r));
      assert.equal(written, expected, `setup=${JSON.stringify(setup)} 不能把无效地域写进 CLI`);
      assert.ok(!written.includes('undefined'), '未选地域不得把 undefined 字符串化后喂给 CLI');
      m.cancel();
    }
  } finally {
    if (hadSetup) fs.writeFileSync(setupFile, before);
    else fs.rmSync(setupFile, { force: true });
    m.cancel();
  }
});
