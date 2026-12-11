// 2026-12-12：QUIC 试点开关守卫——schema 收/拒、投影缺省与坏值、写回落盘、控制面白名单与面板补丁。
'use strict';
// 协议族策略进配置 schema 与投影：默认 auto、非法值被 schema 拒绝、缺失归一为 auto。
// 2026-12-04：补命名隧道地址回归——configOf 与写回流程都不许把 cloudflareNamedUrl 冲成空串。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// core 在模块求值时就算出 relay.json 路径；先挪到临时目录，落盘用例不碰开发机真实状态。
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-quic-config-'));

const { RemoteControlSettingsSchema, configOf } = require('../lib/relay/config-store.js');
const core = require('../lib/relay/core.js');

test('ipVersionPolicy 默认 auto，三档可选，非法值被 schema 拒绝', () => {
  assert.equal(RemoteControlSettingsSchema({}).ipVersionPolicy, 'auto');
  for (const ok of ['auto', 'ipv4-first', 'ipv4-only']) {
    assert.equal(RemoteControlSettingsSchema({ ipVersionPolicy: ok }).ipVersionPolicy, ok);
  }
  assert.throws(() => RemoteControlSettingsSchema({ ipVersionPolicy: 'bogus' }));
});

test('configOf 投影缺省/非法值归一为 auto', () => {
  assert.equal(configOf({}).ipVersionPolicy, 'auto');
  assert.equal(configOf({ ipVersionPolicy: 'ipv4-only' }).ipVersionPolicy, 'ipv4-only');
  assert.equal(configOf({ ipVersionPolicy: 'nonsense' }).ipVersionPolicy, 'auto');
});

const NAMED_URL = 'https://xxx.trycloudflare.com';

// 照 impl.js createConfigStore.update 的写回顺序复刻：configOf → 逐格接收（不在投影里的键会被跳过）
// → 地址两格收敛 → schema → 归一化 → 合并回 state。不落盘：合并进 state 的值就是下一步持久化的值。
function writeBack(state, patch) {
  const next = configOf(state);
  const incoming = patch || {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined || !(key in next)) continue;
    next[key] = value;
  }
  core.applyRelayAddressPatch(next, incoming);
  const parsed = RemoteControlSettingsSchema(next);
  core.normalizeRelayAddresses(parsed);
  Object.assign(state, parsed);
  return configOf(state);
}

test('configOf 保留命名隧道地址，缺省按空串', () => {
  assert.equal(configOf({ cloudflareNamedUrl: NAMED_URL }).cloudflareNamedUrl, NAMED_URL);
  assert.equal(configOf({}).cloudflareNamedUrl, '');
  assert.equal(configOf(core.defaultState()).cloudflareNamedUrl, '');
});

test('写回流程：onAddress 报来的命名隧道地址进得了投影，不被默认空串冲掉', () => {
  const projected = configOf(core.defaultState());
  assert.ok('cloudflareNamedUrl' in projected, '投影里没这格，update 就会把 onAddress 的写入跳过');
  const state = core.defaultState();
  const saved = writeBack(state, { cloudflareNamedUrl: NAMED_URL });
  assert.equal(saved.cloudflareNamedUrl, NAMED_URL);
  assert.equal(state.cloudflareNamedUrl, NAMED_URL, '持久化前 state 里就该拿到固定域名');
  const cleared = writeBack(state, { cloudflareNamedUrl: '' });
  assert.equal(cleared.cloudflareNamedUrl, '', 'onAddressGone 仍能清空');
});

test('quicPilotEnabled 默认关，schema 只收布尔值，configOf 只认显式 true', () => {
  assert.equal(RemoteControlSettingsSchema({}).quicPilotEnabled, false);
  assert.equal(RemoteControlSettingsSchema({ quicPilotEnabled: true }).quicPilotEnabled, true);
  assert.equal(RemoteControlSettingsSchema({ quicPilotEnabled: false }).quicPilotEnabled, false);
  for (const bad of ['true', 1, {}, []]) {
    assert.throws(() => RemoteControlSettingsSchema({ quicPilotEnabled: bad }), `坏值 ${JSON.stringify(bad)} 要被 schema 拒`);
  }
  assert.equal(configOf({}).quicPilotEnabled, false);
  assert.equal(configOf(core.defaultState()).quicPilotEnabled, false);
  assert.equal(configOf({ quicPilotEnabled: true }).quicPilotEnabled, true);
  for (const bad of ['false', 'true', 1, null, {}, []]) {
    assert.equal(configOf({ quicPilotEnabled: bad }).quicPilotEnabled, false, `坏值 ${JSON.stringify(bad)} 按关`);
  }
});

test('写回流程：开关落盘后重读仍是显式 true，关回去也落盘', () => {
  const state = core.defaultState();
  const saved = writeBack(state, { quicPilotEnabled: true });
  assert.equal(saved.quicPilotEnabled, true);
  assert.equal(state.quicPilotEnabled, true);
  core.saveState(state);
  assert.equal(core.loadState().quicPilotEnabled, true, '磁盘上就是显式 true');
  const cleared = writeBack(state, { quicPilotEnabled: false });
  core.saveState(state);
  assert.equal(cleared.quicPilotEnabled, false);
  assert.equal(core.loadState().quicPilotEnabled, false, '关回去也要落盘');
});

test('控制面白名单与面板补丁都带这一格，status 回显供开关预填', () => {
  const plane = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'control-plane.js'), 'utf8');
  const at = plane.indexOf("'/api/relay/config'");
  assert.notEqual(at, -1);
  const end = plane.indexOf('registerRoute', at + 1);
  const route = plane.slice(at, end < 0 ? at + 1600 : end);
  assert.ok(route.includes('patch.quicPilotEnabled = body.quicPilotEnabled'), 'config 路由白名单要收这一格');
  assert.match(plane, /quicPilotEnabled: state\.quicPilotEnabled === true/, 'status 回显当前值供面板预填');

  const dialog = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'components', 'RelayConfigDialog.tsx'), 'utf8');
  assert.match(dialog, /import \{ Switch \} from '@appica\/ui-react\/switch'/, '沿用现有 Switch 组件');
  assert.match(dialog, /if \(quicPilotEnabled !== \(status\.quicPilotEnabled === true\)\) patch\.quicPilotEnabled = quicPilotEnabled/, '保存补丁只在翻开关时带字段');
  assert.match(dialog, /t\('panel\.network\.quicPilot'\)/, '文案走字典');
});
