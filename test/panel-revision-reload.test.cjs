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
