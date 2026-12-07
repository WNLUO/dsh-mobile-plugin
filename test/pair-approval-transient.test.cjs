// 2026-12-08：补「中转代签已收口」与 pairConfirm 帧不含 token 的契约。
// 2026-11-24：配对被拒要分得清「暂时没答上」和「真被策略拒」，别让内部抖动冒充「电脑拒绝新设备」。
'use strict';

/**
 * 守卫：局域网 / 中转配对的「拒绝」必须能分辨来源。
 *
 * 现场：手机在局域网可扫、电脑「允许配对」也开着，同一张有效二维码却时好时坏——扫三四次才成。
 * 根因是旁车问主进程「放不放行」这一发自己挂了（启动 / 重配那几秒、内部超时）时，旧实现把
 * 它 `catch { approved:false }`，于是和「策略真的拒绝」长得一模一样，手机只会看到那句
 * 「码不对 / 电脑拒绝新设备」，看不出是一台电脑自己的抖动。
 *
 * 约定：内部 RPC 失败要**抛出去**（接入层回 5xx 让手机重试），并把真因写进日志；真正的拒绝
 * 与解票失败各有各的日志。这三样任缺一样，守卫就红。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');

test('旁车局域网配对：问主进程放不放行失败时抛错（5xx 重试），不冒充「拒绝」', () => {
  const worker = read('lib', 'sidecar-facade-worker.cjs');
  // 旧的「内部失败 = 拒绝」写法必须消失：它正是这句误报的来源。
  assert.doesNotMatch(
    worker,
    /catch \{ return \{ approved: false, token: null \} \}/,
    '内部 RPC 失败不许直接 return approved:false（会冒充策略拒绝）',
  );
  assert.match(worker, /lan pair approval RPC failed/, '内部 RPC 失败要写日志，真因可查');
  assert.match(worker, /approval-unavailable/, '失败要抛成可识别的原因，交给接入层回 5xx');
});

test('旁车中转配对：内部 RPC 失败同样要记日志', () => {
  const worker = read('lib', 'sidecar-facade-worker.cjs');
  assert.match(worker, /tunnel pair approval RPC failed/, '隧道那条的内部失败也要留痕');
});

test('局域网代理：解票失败 / 真被策略拒各写各的日志，不再混成一句', () => {
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  assert.match(proxy, /lan pair: sealed open failed/, '解票失败要单独记（票据 / 实例号对不上）');
  assert.match(proxy, /lan pair: approval denied by host policy/, '真被策略拒要单独记');
});

test('宿主 /pair：解票失败与策略拒绝各写各的日志', () => {
  const pairing = read('lib', 'mobile', 'pairing.js');
  assert.match(pairing, /pair: sealed open failed/, '解票失败要单独记');
  assert.match(pairing, /pair: approval denied by policy=/, '真被策略拒要单独记');
});

test('局域网配对校验以主进程为准：旁车现取配对码/票据，不再只信自己缓存那份', () => {
  const worker = read('lib', 'sidecar-facade-worker.cjs');
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  const control = read('lib', 'routes', 'control-plane.js');
  assert.match(control, /path: '\/api\/relay\/internal\/pairing'/, '主进程要提供当前配对码 / 票据 / 实例号的内部通道');
  assert.match(worker, /authoritativePairing:/, '旁车要把「现取权威那份」接进去');
  assert.match(worker, /\/api\/relay\/internal\/pairing/, '旁车向主进程现取当前配对');
  assert.match(proxy, /async function resolvePairing\(/, '局域网配对前要现取主进程那份');
  assert.match(proxy, /ticket: pairing\.ticket \|\| ''/, '解票用权威票据，不用旁车缓存');
  assert.match(proxy, /instanceId: pairing\.instanceId/, '实例号也用权威那份');
  // 需求变为不接老配对：六位码入口已停用，不再按码比对；权威配对以票据派生密钥解开。
  assert.doesNotMatch(proxy, /safeEqual\(code, String\(pairing\.code/, '六位码入口已停用，不再按码比对');
});

test('内部环节失手时兜底转本机配对接口，不让用户吃 500', () => {
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  assert.match(proxy, /function forwardPairToUpstream\(req, res, rawBody\)/, '要有「转本机配对接口」的兜底');
  assert.match(proxy, /path: '\/api\/mobile\/v1\/pair'/, '兜底发到电脑本机那条配对接口');
  assert.match(proxy, /approve error（内部通道没答上，改走本机配对接口兜底）/, '内部审批失手要打日志');
  const at = proxy.indexOf('approve error（内部通道没答上');
  assert.ok(at > 0);
  assert.match(proxy.slice(at, at + 500), /forwardPairToUpstream\(req, res, b\)/, '失手后转本机配对接口兜底，而不是回 500');
});

test('兜底撞上「浏览器访问被禁」时换成可区分结果，不冒充策略拒绝', () => {
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  const at = proxy.indexOf('function forwardPairToUpstream');
  assert.ok(at > 0, '兜底转发还在');
  const body = proxy.slice(at, at + 1800);
  assert.match(body, /Browser access is disabled/, '要认出宿主那句浏览器访问被禁');
  assert.match(body, /code: 'approval-unavailable'/, '换成手机能区分的「暂时没准备好」');
  assert.match(body, /res\.writeHead\(503/, '不再是冒充策略拒绝的 403');
  const mutated = body.replace("code: 'approval-unavailable'", "code: 'rejected'");
  assert.doesNotMatch(mutated, /code: 'approval-unavailable'/, '抹掉可区分原因后这条守卫必须转红');
});

test('中转代签已收口：pairConfirm 不带 token，局域网那条也不再签 HMAC', () => {
  const worker = read('lib', 'sidecar-facade-worker.cjs');
  const tunnel = read('lib', 'relay', 'tunnel.js');
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  // 中转 pairRequest 这条只剩决策 + 审计：不再用 lanSecret 签一年期通行证。
  assert.doesNotMatch(worker, /sendPairConfirm\([\s\S]{0,200}signLanToken/, 'pairConfirm 不许再带签名 token');
  assert.match(worker, /legacy-pair-issue/, '命中这条路径要留结构化审计日志');
  assert.doesNotMatch(tunnel, /approved && token \? \{ token \}/, 'pairConfirm 帧里不再有 token 字段');
  // 局域网那条返回的 token 本来就没人用；凭据走 issueCredential 返回的每设备凭据。
  assert.doesNotMatch(proxy, /\.then\(\(\{ approved, token, platform \}\)/, 'onApprove 不再声明没人用的 token');
  assert.doesNotMatch(proxy, /token: result\.approved \? .*signLanToken/, '局域网配对不再另签 HMAC');
});

test('pairConfirm 帧实参：只有 requestId / approved / hostPlatform，token 一格不存在', () => {
  const { RelayTunnel } = require('../lib/relay/tunnel.js');
  const frames = [];
  const tunnel = Object.create(RelayTunnel.prototype);
  tunnel.sendJson = (type, id, payload) => { frames.push({ type, id, payload }); return true; };
  tunnel.sendPairConfirm('req-1', true, 'darwin');
  assert.deepEqual(frames[0].payload, { requestId: 'req-1', approved: true, hostPlatform: 'darwin' });
  assert.equal('token' in frames[0].payload, false);
});
