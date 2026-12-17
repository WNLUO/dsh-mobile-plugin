// 2026-12-17：主账号浏览器授权替换建子账号 + 抄 AccessKey 的回归守卫。
// 钉住：授权链接只从 CLI 输出抓、状态机推进、错误脱敏、版本门槛、取消清状态、白名单放行。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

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
  child.kill = () => { child.killed = true; child.emit('close', 1); };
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

test('版本门槛 3.3.0，低于就拒、高于就过', async () => {
  const m = await load();
  assert.equal(m.versionAtLeast('3.2.9'), false);
  assert.equal(m.versionAtLeast('3.3.0'), true);
  assert.equal(m.versionAtLeast('3.5.2'), true);
  assert.equal(m.versionAtLeast('garbage'), false);
  assert.deepEqual(m.MIN_VERSION, [3, 3, 0]);
});

test('start 抓到链接后进入 awaiting-auth，CLI 成功退出转 done', async () => {
  const m = await load();
  const child = fakeChild();
  const exec = (bin, args, opts, cb) => cb(null, 'Alibaba Cloud CLI 3.5.2\n', '');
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
  const exec = (bin, args, opts, cb) => cb(null, '3.5.2', '');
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
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.match(guide, /主账号浏览器授权/);
  assert.doesNotMatch(guide, /临时 RAM 子账号在网页完成页引导用户自己删除/);
  const copy = readRepo('docs', 'aliyun-cn-1g-frp-guide.md');
  // 两份 guide 正文必须一致（docs 版只多一行读者说明）。
  assert.ok(copy.includes(guide.trim()), 'docs 副本正文要与随包版逐字一致');
});
