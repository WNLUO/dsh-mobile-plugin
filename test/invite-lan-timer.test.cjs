// 2026-12-10：钉住「门面没有 handle 时，发了就不管的回调不抛错」——0.5.177 停用/重载后残留的
// 10 分钟定时器裸调 `.catch`，把桌面宿主打崩（`Timeout._onTimeout`）。
'use strict';

/**
 * 现场：hosted 模式下 `syncSidecar` / 线路 `reconcile` 是稳定外壳的门面方法，外壳 dispose 后
 * current 为空，调用返回 undefined，`undefined.catch` 在调用处**同步**抛出。定时器里没人接这个
 * 异常，于是插件停用约 10 分钟后宿主 exit 1。
 *
 * 这里钉两层：① `settle` 对「返回 undefined 的门面」与同步抛、异步 reject 都不抛；② 装配层所有
 * 「发了就不管」的调用点都走 `settle`，且邀请定时器随本代 dispose 清掉。
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const IMPL = path.join(__dirname, '..', 'lib', 'impl.js');
const read = () => fs.readFileSync(IMPL, 'utf8');

/** 门面无 handle 时的样子（见 `lib/shell/transport-host.js` 的 makeFacade）：方法在，调用返回 undefined。 */
const facadeWithoutHandle = { syncSidecar: () => undefined, reconcile: () => undefined };

test('门面没有 handle 时，settle 裹住的调用不抛错', async () => {
  const { settle } = await import(IMPL);
  assert.equal(typeof settle, 'function', 'settle 应随 impl.js 导出，供回归测试钉住');

  // 先复现现场：裸调就是同步 TypeError（修复前的定时器与 `applyServices` 等调用点）。
  assert.throws(() => facadeWithoutHandle.syncSidecar().catch(() => undefined), TypeError);

  assert.doesNotThrow(() => settle(() => facadeWithoutHandle.syncSidecar()));
  assert.equal(await settle(() => facadeWithoutHandle.syncSidecar()), undefined, '返回 undefined 的门面调用应静默收口');

  // 命令面有 handle 时 syncSidecar 会同步抛（未启动 / 已停），也不许从回调里漏出去。
  assert.doesNotThrow(() => settle(() => { throw new Error('sidecar stopped'); }));
  assert.equal(await settle(async () => { throw new Error('worker unavailable'); }), undefined, '异步 reject 应被吞掉');
});

test('邀请局域网的定时器回调：门面无 handle 时不抛，且随本代 dispose 清掉', async () => {
  const src = read();
  const match = src.match(/inviteLanTimer = setTimeout\(\(\) => \{([\s\S]*?)\}, Math\.max/);
  assert.ok(match, '应能定位邀请局域网定时器的回调（形状变了就更新这条守卫）');
  const run = new Function('settle', 'syncSidecar', `let inviteLanPending = true;\n${match[1]}\nreturn inviteLanPending`);

  const { settle } = await import(IMPL);
  assert.doesNotThrow(() => run(settle, facadeWithoutHandle.syncSidecar), '定时器到点那一下不许抛');
  assert.equal(run(settle, facadeWithoutHandle.syncSidecar), false, '定时器到点要收回临时局域网开关');
});

/** 装配层的调用点形状：这些断言在修复被改回去时必须转红。 */
function verifyFireAndForget(src) {
  assert.doesNotMatch(src, /syncSidecar\(\)\.catch/, '门面 syncSidecar 又裸调 .catch 了：无 handle 时同步抛 TypeError');
  assert.doesNotMatch(src, /cloudflare\.reconcile\?\.\(\)\.catch/, '线路 reconcile 又裸调 .catch 了：无 handle 时同步抛 TypeError');
  const settled = (src.match(/settle\(\(\) => syncSidecar\(\)\)/g) || []).length;
  assert.ok(settled >= 6, `门面 syncSidecar 的调用点都该走 settle（预期至少 6 处，实得 ${settled}）`);
  assert.match(
    src,
    /ctx\.effect\(\(\) => \(\) => \{ clearTimeout\(inviteLanTimer\); inviteLanTimer = null \}, `\$\{name\}: invite LAN timer`\)/,
    '邀请局域网定时器要登记到本代 effect，随 dispose 清掉（跨代残留就是这次崩溃的根因）',
  );
}

test('装配层：「发了就不管」的门面调用统一走 settle，邀请定时器随本代清理', () => {
  verifyFireAndForget(read());
});

test('变异：定时器改回裸调 .catch 会被上面那条守卫拒绝', () => {
  const src = read();
  const mutated = src.replace(
    'settle(() => syncSidecar()) }, Math.max',
    'void syncSidecar().catch(() => undefined) }, Math.max',
  );
  assert.notEqual(mutated, src, '变异替换必须命中源码');
  assert.throws(() => verifyFireAndForget(mutated), assert.AssertionError);
});
