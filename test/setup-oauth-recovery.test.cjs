// 本次改动：反馈 8960:26284 —— 授权页内存停在 error、后端已被 AI 重启完成时能自动拉回，不再必须手动刷新。
// 组件假体沿用 network-remediation-t14.test.cjs 的 Babel/VM + 最小 hooks 假体，直接驱动真实 TSX 的 effect。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'React', 'src', 'components', 'AISetupPage.tsx');
const appManifest = path.join(ROOT, '..', 'app', 'package.json');
const runtimeOptions = { skip: fs.existsSync(appManifest) ? false : '主仓 app/ 不在场，缺少 TS 测试转译器' };
const requireApp = fs.existsSync(appManifest) ? createRequire(appManifest) : null;
const babel = requireApp ? requireApp('@babel/core') : null;
const preset = requireApp ? requireApp.resolve('@react-native/babel-preset') : null;
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('源码契约：恢复 GET 保留 oauthStarted 防竞态，轮询覆盖 error 但不在 done 反复转', () => {
  const page = fs.readFileSync(PAGE, 'utf8');
  assert.match(page, /if \(alive && !oauthStarted\.current && reply\.ok && reply\.state\) applyOAuthState\(reply\.state\)/,
    '恢复 GET 在途遇到「开始授权」时不能被旧响应覆盖');
  assert.match(page, /\['starting', 'awaiting-auth', 'error'\]\.includes\(oauth\.status\)/,
    'error 态也要继续看后端，AI 重启授权后才能拉回 done');
  assert.match(page, /if \(oauth\.status === 'error' && reply\.state\.status === 'error'\) return/,
    '后端仍是同一个 error 时不要覆盖本地提示、也不要反复叫 AI');
  assert.doesNotMatch(page, /'error'\]\.includes\(oauth\.status\)[\s\S]{0,600}'done'/,
    '正常终态 done 必须停轮询');
  assert.match(page, /CALLBACK_PORT_ERROR_RE\.test\(reply\.state\.detail \|\| ''\) && !callbackPortRetried\.current/,
    '端口错误自动切无浏览器仍只重试一次');
  assert.match(page, /void notifyFailure\(`主账号授权失败：\$\{reply\.state\.detail \|\| '未知原因'\}`, true\)/,
    '从活动中转进 error 仍照旧通知 AI');
  assert.match(page, /state\.step === 4 && oauth\?\.status !== 'done'/,
    '授权未完成时底部「下一步」隐藏');
});

/** 最小 hooks 假体：让真实 AISetupPage 的 effect 在第 4 步跑起来，只替网络与计时器。 */
function mountSetupPage({ initialOauth, initialCredStatus = '', backend }) {
  const slots = [];
  let cursor = 0;
  let effectQueue = [];
  let useStateOrder = 0;
  let useRefOrder = 0;
  let intervalId = 0;
  const refs = [];
  const timers = new Map();
  const notifications = [];
  const oauthGets = [];
  let tree = null;

  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, ...(children.length ? { children: children.flat(Infinity) } : {}) } }),
    Fragment: 'Fragment',
    useState(initial) {
      const at = cursor++;
      if (!(at in slots)) {
        const order = useStateOrder++;
        // 组件内前两个 useState 依次是 state、oauth；把页面钉在第 4 步并注入内存里的 oauth 态。
        slots[at] = order === 0
          ? { ...initial, step: 4 }
          : order === 2
            ? initialOauth
            : order === 8
              ? initialCredStatus
            : typeof initial === 'function' ? initial() : initial;
      }
      return [slots[at], (next) => { slots[at] = typeof next === 'function' ? next(slots[at]) : next; }];
    },
    useRef(initial) {
      const at = cursor++;
      if (!(at in slots)) {
        const ref = { current: initial };
        slots[at] = ref;
        refs[useRefOrder++] = ref;
      }
      return slots[at];
    },
    useMemo(fn) { cursor++; return fn(); },
    useCallback(fn) { cursor++; return fn; },
    useEffect(fn, deps) {
      const at = cursor++;
      const previous = slots[at];
      if (!previous || !deps || deps.some((value, i) => value !== previous.deps[i])) {
        effectQueue.push(() => { previous?.cleanup?.(); slots[at] = { deps, cleanup: fn() }; });
      }
    },
  };
  const api = {
    apiGet(url) {
      if (url === '/api/relay/agent/aliyun-oauth') {
        oauthGets.push(url);
        return Promise.resolve(backend());
      }
      return Promise.resolve({ ok: false });
    },
    apiPost(url, body) {
      if (body?.action === 'notify') notifications.push(body.notice);
      return Promise.resolve({ ok: false });
    },
    errorText: (error) => String(error),
    panelApiUrl: (url) => url,
    replyErrorText: () => '',
  };
  const ui = new Proxy({}, { get: (_target, key) => key === '__esModule' ? true : key });
  const requireStub = (id) => {
    if (id.startsWith('@babel/runtime/')) return requireApp(id);
    if (id === 'react') return { ...react, default: react, __esModule: true };
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), jsxDEV: (type, props) => ({ type, props }), Fragment: 'Fragment' };
    if (id.includes('../lib/api.ts')) return api;
    if (id.includes('../lib/setup-permissions.ts')) return { cdtPending: () => false, permissionChecksPass: () => false };
    if (id.includes('SetupRelaySwitchPrompt')) return { SetupRelaySwitchPrompt: () => null };
    return ui;
  };
  // 测试 VM 里没有 Vite 的 import.meta.env，替换成常量只影响假体装载，不改真实源码。
  const source = fs.readFileSync(PAGE, 'utf8').replaceAll('import.meta.env.DEV', 'false');
  const code = babel.transformSync(source, { filename: PAGE, presets: [preset], configFile: false, babelrc: false }).code;
  const module = { exports: {} };
  const storage = new Map();
  const windowFake = {
    location: { search: '', reload() {}, assign() {} },
    addEventListener() {}, removeEventListener() {}, open() {}, confirm: () => true,
    setTimeout: () => 1, clearTimeout() {},
    setInterval(fn, ms) { const id = ++intervalId; timers.set(id, { fn, ms }); return id; },
    clearInterval(id) { timers.delete(id); },
  };
  vm.runInNewContext(code, {
    module, exports: module.exports, require: requireStub, AbortController, performance, URLSearchParams,
    setInterval: windowFake.setInterval, clearInterval: windowFake.clearInterval,
    setTimeout: () => 1, clearTimeout() {},
    window: windowFake,
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) },
  });
  const render = () => { cursor = 0; effectQueue = []; tree = module.exports.AISetupPage(); return tree; };
  const flush = () => { const pending = effectQueue; effectQueue = []; for (const effect of pending) effect(); };
  const tickPoll = async () => {
    for (const timer of [...timers.values()]) {
      if (timer.ms === 3000) timer.fn();
    }
    await settle();
  };
  const hasNextButton = () => JSON.stringify(tree).includes('已完成授权，下一步');
  return {
    render, flush, tickPoll, hasNextButton,
    get oauth() { return slots[2]; },
    get oauthGets() { return oauthGets; },
    get notifications() { return notifications; },
    get pollTimers() { return [...timers.values()].filter((timer) => timer.ms === 3000); },
    get credStatus() { return slots[10]; },
    // AISetupPage 里第 2 个 useRef 是 oauthStarted（第 1 个是 callbackPortRetried）。
    get oauthStartedRef() { return refs[1]; },
  };
}

test('error 态轮询拉回后端 done，「下一步」恢复显示且终态停轮询', runtimeOptions, async () => {
  let backend = { ok: true, state: { status: 'error', signInUrl: '', detail: '后端错误' } };
  const page = mountSetupPage({
    initialOauth: { status: 'error', signInUrl: '', detail: '页面旧错误' },
    initialCredStatus: '页面旧错误',
    backend: () => backend,
  });
  page.render();
  page.flush();
  assert.equal(page.pollTimers.length, 1, '停在 error 态时仍有授权轮询');
  assert.equal(page.hasNextButton(), false, 'error 态底部「下一步」隐藏');

  await page.tickPoll();
  await page.tickPoll();
  assert.equal(page.oauthGets.length, 2, 'error 态按 3 秒轮询继续拉后端');
  assert.equal(page.oauth.status, 'error');
  assert.equal(page.credStatus, '页面旧错误', '后端仍是 error 时别用轮询覆盖本地提示');
  assert.equal(page.notifications.length, 0, '后端仍是 error 时别反复通知 AI');

  // AI 重启授权完成，后端已 done；下一次轮询把页面内存里的 error 拉回 done。
  backend = { ok: true, state: { status: 'done', signInUrl: '', detail: '' } };
  await page.tickPoll();
  assert.equal(page.oauth.status, 'done', '不用手动刷新即可同步后端 done');
  page.render();
  assert.equal(page.hasNextButton(), true, '「下一步」按钮重新出现');
  page.flush();
  assert.equal(page.pollTimers.length, 0, 'done 后轮询停止');
  await page.tickPoll();
  assert.equal(page.oauthGets.length, 3, '正常终态不再反复轮询');
});

test('恢复 GET 在途时 oauthStarted 已置位，旧响应不覆盖新一轮状态', runtimeOptions, async () => {
  let resolveGet;
  const page = mountSetupPage({
    initialOauth: null,
    backend: () => new Promise((resolve) => { resolveGet = resolve; }),
  });
  page.render();
  page.flush();
  assert.equal(page.oauthGets.length, 1, '内存无授权态时发恢复 GET');
  assert.equal(page.oauthStartedRef.current, false);

  page.oauthStartedRef.current = true;
  resolveGet({ ok: true, state: { status: 'done', signInUrl: '', detail: '' } });
  await settle();
  assert.equal(page.oauth, null, '恢复 GET 在「开始授权」之后到达，不能覆写新一轮状态');
});
