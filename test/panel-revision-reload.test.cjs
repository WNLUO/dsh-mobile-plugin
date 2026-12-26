// 2026-12-26：补面板页自刷新与旧桌面客户端半边检测的守卫。
/** 热重载后内嵌控制台自动刷新：宿主状态带面板产物 revision，客户端据此重开 iframe。 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const controlPlane = fs.readFileSync(path.join(root, 'lib', 'routes', 'control-plane.js'), 'utf8');
const client = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8');
const reload = fs.readFileSync(path.join(root, 'scripts', 'reload-dev.mjs'), 'utf8');

function fakeElement(tag) {
  return {
    tag,
    children: [],
    style: {},
    attributes: {},
    parentElement: null,
    setAttribute(name, value) { this.attributes[name] = value; },
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; },
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(x => x !== this); },
    addEventListener() {},
    removeEventListener() {},
    querySelector(selector) {
      for (const child of this.children) {
        if (child.tag === selector) return child;
        const found = child.querySelector && child.querySelector(selector);
        if (found) return found;
      }
      return null;
    },
  };
}

function dialogHarness(mutate = (source) => source) {
  const start = mutate(client).indexOf('    function createDiagnosisDialog(doc) {');
  const end = mutate(client).indexOf('    /** 复制一段文字', start);
  assert.ok(start > 0 && end > start, '客户端要有内嵌窗工厂');
  const doc = { body: fakeElement('body'), activeElement: null, createElement: fakeElement, addEventListener() {}, removeEventListener() {} };
  const context = {
    doc,
    window: { addEventListener() {}, removeEventListener() {}, setTimeout: () => 1, clearTimeout() {} },
    DIAG_MARK: 'data-dshm-diag',
    markModal() {},
    tellFrame() {},
    PANEL_STATE: 'dsh-mobile-plugin:panel-state',
    PANEL_ACTION: 'dsh-mobile-plugin:panel-action',
    PANEL_OPEN_PAGES: new Set(['console', 'remote']),
    PANEL_LOAD_TIMEOUT_MS: 20000,
  };
  vm.createContext(context);
  vm.runInContext(`${mutate(client).slice(start, end)}\nthis.factory = createDiagnosisDialog;`, context);
  return context.factory(doc);
}

test('面板产物 revision 变化时重开内嵌 iframe，同一 revision 不反复重开', () => {
  const dialog = dialogHarness();
  const spec = { keep: true, title: '控制台', frame: { src: '/api/relay/panel/console' } };
  const first = dialog.open(spec);
  const firstFrame = first.querySelector('iframe');
  assert.equal(firstFrame.attributes.src, '/api/relay/panel/console');
  assert.equal(dialog.syncPanel(0), false, '没有 revision 不动');
  assert.equal(dialog.syncPanel(1700000000001), true, '新产物要重开');
  const secondFrame = first.querySelector('iframe');
  assert.notEqual(secondFrame, firstFrame, 'iframe 必须重建，旧 JS 才会退场');
  assert.match(secondFrame.attributes.src, /__dsh_rev=1700000000001/);
  assert.equal(dialog.syncPanel(1700000000001), false, '同一 revision 不重复重开');
  assert.equal(dialog.syncPanel(1700000000002), true, '又一次热重载继续重开');
  assert.match(first.querySelector('iframe').attributes.src, /__dsh_rev=1700000000002/);
});

test('变异证明：撤掉 syncPanel 或 revision 注入会转红', () => {
  const original = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8');
  const noSync = original.replace('return { open, hide, note, dispose, syncPanel };', 'return { open, hide, note, dispose };');
  assert.notEqual(noSync, original);
  assert.throws(() => {
    const dialog = dialogHarness(() => noSync);
    dialog.open({ keep: true, frame: { src: '/api/relay/panel/console' } });
    dialog.syncPanel(1);
  }, TypeError);
});

test('控制面与重载脚本：状态带面板产物 revision，重载后核对宿主吐出的产物', () => {
  assert.match(controlPlane, /function panelRevision\(\)[\s\S]{0,160}statSync\(PANEL_FILE\)\.mtimeMs/);
  assert.match(controlPlane, /fields\.panelRevision = take\('panelRevision', panelRevision, 0\)/);
  assert.match(controlPlane, /data: \{ \.\.\.result, panelRevision: panelRevision\(\) \}/);
  assert.match(client, /panelRevision: Number\(value\.panelRevision\) \|\| 0/);
  assert.equal((client.match(/syncPanel\(summary\.panelRevision\)|syncPanel\(view\.panelRevision\)/g) ?? []).length, 2, '手机与电脑两处状态刷新都要核对产物');
  assert.match(reload, /\/api\/relay\/panel\/console/);
  assert.match(reload, /served !== disk/);
});

test('变异证明：状态漏带 panelRevision 会被契约拒绝', () => {
  const mutated = controlPlane.replace("fields.panelRevision = take('panelRevision', panelRevision, 0)\n", '');
  assert.notEqual(mutated, controlPlane);
  assert.throws(() => assert.match(mutated, /fields\.panelRevision = take\('panelRevision', panelRevision, 0\)/), assert.AssertionError);
});

test('面板页自带 revision 自刷新：基准随首拍建立，换产物才整页重载', () => {
  const src = fs.readFileSync(path.join(root, 'React', 'src', 'lib', 'panel-revision.ts'), 'utf8');
  const block = src.match(/export function shouldReloadPanel\([\s\S]*?\n\}/);
  assert.ok(block, 'panel-revision.ts 没有 shouldReloadPanel 纯判据');
  const js = block[0]
    .replace('export function', 'function')
    .replace(/:\s*\{\s*baseline: number \| null;\s*reload: boolean\s*\}/g, '')
    .replace(/baseline: number \| null/g, 'baseline')
    .replace(/incoming: unknown/g, 'incoming');
  const decide = new Function(`${js}; return shouldReloadPanel;`)();

  assert.deepEqual(decide(null, undefined), { baseline: null, reload: false }, '读不到 revision 不动页面');
  assert.deepEqual(decide(null, 1001), { baseline: 1001, reload: false }, '首拍只立基准不刷新');
  assert.deepEqual(decide(1001, 1001), { baseline: 1001, reload: false }, '同一产物不重复刷新');
  assert.deepEqual(decide(1001, 1002), { baseline: 1001, reload: true }, '产物换了才刷新');
  assert.deepEqual(decide(1001, '0'), { baseline: 1001, reload: false }, '非法 revision 不刷新');

  assert.match(src, /pageVisible\(\)/, '轮询要看页面可见性，父窗收起后不许动');
  assert.match(src, /__dsh_rev/, '刷新要带 revision 查询串，避免缓存命中旧产物');
  assert.match(src, /apiGet<StatusView>\('\/api\/relay\/status'\)/, '要读宿主状态的 panelRevision');
  assert.match(fs.readFileSync(path.join(root, 'React', 'src', 'Shell.tsx'), 'utf8'), /usePanelRevisionWatch\(\)/, '外壳没挂自刷新');
  assert.match(fs.readFileSync(path.join(root, 'React', 'src', 'lib', 'api.ts'), 'utf8'), /panelRevision\?: number/, 'StatusView 契约缺 panelRevision');
});

test('变异证明：自刷新判据或可见性门被撤掉会被抓住', () => {
  const src = fs.readFileSync(path.join(root, 'React', 'src', 'lib', 'panel-revision.ts'), 'utf8');
  const noChange = src.replace('return { baseline, reload: revision !== baseline }', 'return { baseline, reload: false }');
  assert.notEqual(noChange, src);
  assert.doesNotMatch(noChange, /reload: revision !== baseline/);
  const noVisibility = src.replaceAll('if (!alive || !pageVisible()) return', 'if (!alive) return');
  assert.notEqual(noVisibility, src);
  assert.equal((noVisibility.match(/pageVisible\(\)/g) ?? []).length, 0);
});

test('重载脚本如实提示旧桌面客户端半边，纯判据可验', () => {
  const block = reload.match(/function clientHalfStale\([\s\S]*?\n\}/);
  assert.ok(block, 'reload-dev.mjs 没有 clientHalfStale 判据');
  const stale = new Function(`${block[0]}; return clientHalfStale;`)();

  assert.equal(stale(1_700_000_000_000, 1_700_000_000_001), true, '客户端比窗口新 = 半边陈旧');
  assert.equal(stale(1_700_000_000_000, 1_699_999_999_999), false, '客户端比窗口旧 = 半边是最新的');
  assert.equal(stale(null, 1_700_000_000_001), false, '读不到窗口启动时刻不误报');
  assert.match(reload, /clientHalfStale\(guiStart, clientMtime\)/, '重载收尾没有做陈旧检测');
  assert.match(reload, /关掉再点开一次/, '提示没有给可执行的做法');

  const noCheck = reload.replace('if (clientHalfStale(guiStart, clientMtime)) {', 'if (false) {');
  assert.notEqual(noCheck, reload);
  assert.doesNotMatch(noCheck, /clientHalfStale\(guiStart, clientMtime\)/);
});
