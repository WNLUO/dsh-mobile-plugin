/** 内嵌控制台收起/重开与配对码错开时的二维码恢复：不许停在无报错的「还没取到二维码」。 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const src = path.join(__dirname, '..', 'React', 'src');
const read = (name) => fs.readFileSync(path.join(src, name), 'utf8');

function visibilityHarness(mutate = (source) => source) {
  const events = [];
  let onMessage = null;
  const document = {
    hidden: false,
    dispatchEvent(event) {
      events.push(event.type);
    },
  };
  const window = {
    parent: {},
    addEventListener(type, listener) {
      if (type === 'message') onMessage = listener;
    },
    removeEventListener() {
      onMessage = null;
    },
  };
  const code = stripTypeScriptTypes(mutate(read('lib/embed-visibility.ts')), { mode: 'strip' })
    .replace(/export function/g, 'function');
  const context = { window, document, Event: class Event { constructor(type) { this.type = type; } } };
  vm.createContext(context);
  vm.runInContext(`${code}\nthis.embed = { pageVisible, watchEmbedVisibility };`, context);
  const dispose = context.embed.watchEmbedVisibility();
  return {
    api: context.embed,
    events,
    parentVisible(visible) {
      assert.ok(onMessage, '内嵌页应监听父窗口消息');
      onMessage({ data: { type: 'dsh-mobile-plugin:panel-visibility', visible } });
    },
    dispose,
  };
}

test('父窗口收起/展开补发 visibilitychange，触发页内恢复逻辑', () => {
  const env = visibilityHarness();
  try {
    assert.equal(env.api.pageVisible(), true);
    env.parentVisible(false);
    assert.equal(env.api.pageVisible(), false, '收起后轮询应停');
    assert.deepEqual(env.events, ['visibilitychange'], '收起瞬间要通知页内监听者');
    env.parentVisible(false);
    assert.deepEqual(env.events, ['visibilitychange'], '重复收起不反复唤醒');
    env.parentVisible(true);
    assert.equal(env.api.pageVisible(), true, '展开后轮询恢复');
    assert.deepEqual(env.events, ['visibilitychange', 'visibilitychange']);
  } finally {
    env.dispose();
  }
});

test('变异证明：去掉补发事件，父窗口展开不再通知页内', () => {
  const original = read('lib/embed-visibility.ts');
  const mutated = original.replace(/document\.dispatchEvent\(new Event\('visibilitychange'\)\)/, 'void 0');
  assert.notEqual(mutated, original, '变异要真的改动源码');
  const assertRecovers = (mutate) => {
    const env = visibilityHarness(mutate);
    try {
      env.parentVisible(false);
      env.parentVisible(true);
      assert.deepEqual(env.events, ['visibilitychange', 'visibilitychange'], '收起与展开都要通知页内');
    } finally {
      env.dispose();
    }
  };
  assertRecovers((source) => source);
  assert.throws(() => assertRecovers(() => mutated), assert.AssertionError);
});

function recoveryHarness(mutate = (source) => source) {
  const refs = [];
  const effects = [];
  let visible = true;
  let depsBySlot = [];
  let refSlot = 0;
  let effectSlot = 0;
  const document = {
    addEventListener(type, listener) {
      if (type === 'visibilitychange') effects.listener = listener;
    },
    removeEventListener() {
      effects.listener = null;
    },
  };
  const code = stripTypeScriptTypes(mutate(read('lib/usePairingRecovery.ts')), { mode: 'strip' })
    .replace(/import[^\n]+\n/g, '')
    .replace(/export function/g, 'function')
    .replace(/\): string \{/g, ') {');
  const context = {
    document,
    useRef(value) {
      const slot = refSlot++;
      if (refs[slot]) refs[slot].current = value;
      else refs.push({ current: value });
      return refs[slot];
    },
    useEffect(callback, next) {
      const slot = effectSlot++;
      const changed = !depsBySlot[slot] || next.some((value, index) => value !== depsBySlot[slot][index]);
      depsBySlot[slot] = next;
      effects.push(changed ? callback : null);
    },
    pageVisible: () => visible,
    t: (key) => key,
  };
  vm.createContext(context);
  vm.runInContext(`${code}\nthis.recovery = usePairingRecovery;`, context);
  return {
    render(args) {
      refSlot = 0;
      effectSlot = 0;
      effects.length = 0;
      return context.recovery(args);
    },
    setVisible(next) {
      visible = next;
    },
    fireVisible() {
      assert.ok(effects.listener, '恢复逻辑要监听 visibilitychange');
      effects.listener();
    },
    runEffects() {
      for (const effect of effects) if (effect) effect();
    },
  };
}

function assertRecovery(mutate) {
  const env = recoveryHarness(mutate);
  const calls = { status: 0, pairing: 0 };
  const loadStatus = async () => { calls.status++; };
  const loadPairing = async () => { calls.pairing++; };
  const status = { enabled: true, pairingCode: '111111' };

  // 收起时不补取；重新可见且还没拿到码时补一发，不做成轮询。
  env.setVisible(false);
  env.render({ status, pairing: null, pairingError: '', loadStatus, loadPairing });
  env.runEffects();
  env.fireVisible();
  assert.equal(calls.pairing, 0, '收起时不取码');
  env.setVisible(true);
  env.fireVisible();
  assert.equal(calls.pairing, 1, '重新可见时补取一发');

  // 已经是当前这张码就不再重复取。
  env.render({ status, pairing: { svg: '<svg/>', pairingCode: '111111' }, pairingError: '', loadStatus, loadPairing });
  env.runEffects();
  env.fireVisible();
  assert.equal(calls.pairing, 1, '已有当前码时不再重复取');

  // 状态与配对码错开：同时补读 status 与 pairing，且给出可重试的错误占位。
  calls.status = 0;
  calls.pairing = 0;
  const error = env.render({
    status,
    pairing: { svg: '<svg/>', pairingCode: '222222' },
    pairingError: '',
    loadStatus,
    loadPairing,
  });
  env.runEffects();
  assert.equal(calls.status, 1, '错开时补读 status');
  assert.equal(calls.pairing, 1, '错开时补取 pairing');
  assert.equal(error, 'panel.pairing.qrFailed', '错开未自愈时不留无报错的死转圈');
}

test('恢复逻辑：重开补取、错开时自愈且给出可重试占位', () => {
  assertRecovery((source) => source);
});

test('变异证明：撤掉重开补取、错开补读 status 或错误占位都会转红', () => {
  const original = read('lib/usePairingRecovery.ts');
  for (const [label, from, to] of [
    ['重开补取', '        void loadPairing()\n      }', '        /* 撤掉 */\n      }'],
    ['错开补读 status', '      void loadStatus()\n      void loadPairing()', '      void loadPairing()'],
    ['错误占位', "    ? t('panel.pairing.qrFailed')", "    ? ''"],
  ]) {
    const mutated = original.replace(from, to);
    assert.notEqual(mutated, original, `${label}的变异要真的改动源码`);
    assert.throws(() => assertRecovery(() => mutated), assert.AssertionError, `${label}被撤掉必须转红`);
  }
});

function assertConsoleWiring(consoleSrc) {
  assert.match(consoleSrc, /import \{ usePairingRecovery \} from '\.\/lib\/usePairingRecovery\.ts'/);
  assert.match(
    consoleSrc,
    /usePairingRecovery\(\{ status, pairing, pairingError, loadStatus, loadPairing \}\)/,
    '控制台接上二维码恢复逻辑',
  );
  assert.match(consoleSrc, /error=\{pairingRecoveryError\}/, '卡片收到恢复逻辑给出的可重试错误');
  assert.doesNotMatch(consoleSrc, /setInterval\([\s\S]{0,200}loadPairing/, '恢复逻辑不许退化成轮询');
}

test('控制台接线：恢复逻辑挂在二维码卡片上', () => {
  assertConsoleWiring(read('Console.tsx'));
});

test('变异证明：撤掉接线会转红', () => {
  const original = read('Console.tsx');
  const mutated = original.replace('error={pairingRecoveryError}', 'error={pairingError}');
  assert.notEqual(mutated, original, '变异要真的改动源码');
  assert.throws(() => assertConsoleWiring(mutated), assert.AssertionError);
});
