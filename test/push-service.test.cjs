// 2026-12-28：补已下线推送入口的主机名识别、清理与运行期拒绝用例。
// 2026-12-27：补 pushConfiguredOf —— 「配没配推送」的判据（通知出口据此在没配时整条链路不碰）。
// 2026-12-26：新增——推送服务目标解析（push-service.js）的守卫。
// 需求变更：离线推送从总控拆成独立服务（dsh-push），所以这里同时守住「配了就打它」与
// 「没配照旧退回总控」两条路，以及两把 key 各自能干什么的边界。
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  DEFAULT_PUSH_URL, PUSH_PATH_PREFIX, pushBaseUrlOf, pushKeysOf, effectivePushUrlOf, pushConfiguredOf,
  pushSendTargetOf, pushSnapshotOf, ensurePushCredentials, startPushBootstrap,
} = require('../lib/mobile/push-service.js');
const { controlPushTargetOf } = require('../lib/relay/control-token.js');
const { isRetiredPushUrl, clearRetiredPushConfig } = require('../lib/mobile/push-retired.cjs');

const PUSH = 'https://push.test';
const CONTROL = 'https://control.test/findme';

/** 环境变量优先级高于文件，用例之间必须清干净，否则一条泄漏会污染全部。 */
function withEnv(vars, run) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('入口：末尾斜杠去掉，解析不出来的当没配', () => {
  assert.equal(pushBaseUrlOf({ pushUrl: '  https://push.test///  ' }), 'https://push.test');
  assert.equal(pushBaseUrlOf({ pushUrl: 'not a url' }), '');
  assert.equal(pushBaseUrlOf({ pushUrl: '' }), '');
  assert.equal(pushBaseUrlOf({}), '');
  assert.equal(pushBaseUrlOf(null), '');
});

test('入口：环境变量压过文件', () => {
  withEnv({ DSH_PUSH_URL: 'https://env.test' }, () => {
    assert.equal(pushBaseUrlOf({ pushUrl: PUSH }), 'https://env.test');
  });
});

/**
 * 「配没配推送」是通知出口的总闸（`push-notify.js` 的 `deps.enabled`）：判宽一点 ——
 * 只要 `push*` / `control` 任一项有值就算配了。判窄了会把「自举还没换到 sendKey」的机器
 * 当成没配，那一段时间里的通知就静默丢了。
 */
test('配没配推送：任一项有值就算配了，全空才是没配', () => {
  const clean = {
    DSH_PUSH_URL: undefined,
    DSH_PUSH_SEND_KEY: undefined,
    DSH_PUSH_REGISTER_KEY: undefined,
    DSH_CONTROL_URL: undefined,
    DSH_PUSH_DEFAULT_URL: undefined,
  };
  withEnv(clean, () => {
    assert.equal(pushConfiguredOf(null), false);
    assert.equal(pushConfiguredOf({}), false, '全空 = 没配');
    assert.equal(pushConfiguredOf({ pushUrl: '   ' }), false, '只有空白也算没配');
    assert.equal(pushConfiguredOf({ pushUrl: PUSH }), true, '只有入口');
    assert.equal(pushConfiguredOf({ pushSendKey: 'send-1' }), true, '只有 sendKey（入口还没填）');
    assert.equal(pushConfiguredOf({ pushRegisterKey: 'reg-1' }), true, '只有 registerKey（自举中）');
    assert.equal(pushConfiguredOf({ pushSecret: 'secret-1' }), true, '只有自举秘密');
    assert.equal(pushConfiguredOf({ controlUrl: CONTROL }), true, '退回总控那条老路也算配了');
  });
  withEnv({ ...clean, DSH_PUSH_SEND_KEY: 'env-send' }, () => {
    assert.equal(pushConfiguredOf({}), true, '环境变量同样算配了');
  });
});

test('两把 key 现读，环境变量优先', () => {
  withEnv({ DSH_PUSH_SEND_KEY: undefined, DSH_PUSH_REGISTER_KEY: undefined }, () => {
    assert.deepEqual(
      pushKeysOf({ pushSendKey: ' s ', pushRegisterKey: ' r ', pushSecret: ' k ' }),
      { sendKey: 's', registerKey: 'r', secret: 'k' },
    );
  });
  withEnv({ DSH_PUSH_SEND_KEY: 'env-s' }, () => {
    assert.equal(pushKeysOf({ pushSendKey: 'file-s' }).sendKey, 'env-s');
  });
});

test('发送目标：配了推送服务就打它，令牌用 sendKey', () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_PUSH_SEND_KEY: undefined }, () => {
    const target = pushSendTargetOf({
      instanceId: 'inst-1', pushUrl: PUSH, pushSendKey: 'send-1', controlUrl: CONTROL, controlToken: 'ctl',
    });
    // 目标里带的是**已经拼好前缀**的入口（push-notify 只往后接 `/push/send`）。
    assert.deepEqual(target, {
      baseUrl: `${PUSH}${PUSH_PATH_PREFIX}`, token: 'send-1', instanceId: 'inst-1', via: 'push',
    });
  });
});

test('发送目标：没配推送服务就退回总控', () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_PUSH_SEND_KEY: undefined }, () => {
    const target = pushSendTargetOf({
      instanceId: 'inst-1', controlUrl: CONTROL, controlToken: 'ctl',
    });
    assert.equal(target.via, 'control');
    assert.equal(target.baseUrl, CONTROL);
    assert.equal(target.token, 'ctl');
  });
});

test('发送目标：配了一半不偷偷退回总控', () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_PUSH_SEND_KEY: undefined }, () => {
    // 入口配了、key 没给：这是配置写了一半。退回总控会让通知从一条用户不知道的通道发出去，
    // 所以宁可不发 —— 帧进落盘发件箱，配置补上就自动重放。
    assert.equal(pushSendTargetOf({
      instanceId: 'inst-1', pushUrl: PUSH, controlUrl: CONTROL, controlToken: 'ctl',
    }), null);
  });
});

test('发送目标：两边都没配回 null，形状与以前一致', () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_PUSH_SEND_KEY: undefined, DSH_CONTROL_URL: undefined }, () => {
    assert.equal(pushSendTargetOf({ instanceId: 'inst-1' }), null);
    // 没有实例号也发不出去（总控那条同样要求实例号）。
    assert.equal(pushSendTargetOf({ pushUrl: PUSH, pushSendKey: 'send-1' }), null);
  });
});

test('下发给手机的 push 两格：入口 + 登记令牌，缺一个就整格不发', () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_PUSH_REGISTER_KEY: undefined, DSH_CONTROL_URL: undefined, DSH_PUSH_DEFAULT_URL: undefined }, () => {
    assert.deepEqual(
      pushSnapshotOf({ pushUrl: PUSH, pushRegisterKey: 'reg-1' }),
      { url: `${PUSH}${PUSH_PATH_PREFIX}`, registerKey: 'reg-1' },
    );
    // 只配了 sendKey：手机没有登记令牌，不下发。
    assert.equal(pushSnapshotOf({ pushUrl: PUSH, pushSendKey: 'send-1' }), null);
    // 2026-12-27 起默认入口是空的（推送默认关闭）：没显式配入口就整格不下发。
    assert.equal(DEFAULT_PUSH_URL, '');
    assert.equal(pushSnapshotOf({ pushRegisterKey: 'reg-1' }), null);
    assert.equal(pushSnapshotOf({}), null);
    // 自己搭了总控：内置入口不插手，格子不下发。
    assert.equal(pushSnapshotOf({ pushRegisterKey: 'reg-1', controlUrl: CONTROL }), null);
  });
});

test('两把 key 不串：登记令牌进不了发送目标', () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_PUSH_SEND_KEY: undefined, DSH_PUSH_REGISTER_KEY: undefined }, () => {
    const target = pushSendTargetOf({ instanceId: 'inst-1', pushUrl: PUSH, pushRegisterKey: 'reg-1' });
    // 只有 registerKey 时发送目标是 null，绝不会拿它去发通知。
    assert.equal(target, null);
    // 反过来，下发给手机的格子里不进 sendKey。
    assert.deepEqual(
      pushSnapshotOf({ pushUrl: PUSH, pushSendKey: 'send-1', pushRegisterKey: 'reg-1' }),
      { url: `${PUSH}${PUSH_PATH_PREFIX}`, registerKey: 'reg-1' },
    );
  });
});

test('总控那条老路仍然原样可用（回退不是死代码）', () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_PUSH_SEND_KEY: undefined }, () => {
    const state = { instanceId: 'inst-1', controlUrl: CONTROL, controlToken: 'ctl' };
    const viaFallback = pushSendTargetOf(state);
    const direct = controlPushTargetOf(state);
    assert.deepEqual({ ...viaFallback, via: undefined }, { ...direct, via: undefined });
  });
});

test('默认入口：两个都没显式配时才用它（自己搭总控的人不被顶掉）', () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_CONTROL_URL: undefined, DSH_PUSH_DEFAULT_URL: undefined }, () => {
    // 什么都没配：用内置入口（这就是「零配置」的落点）。
    assert.equal(effectivePushUrlOf({ instanceId: 'inst-1' }), DEFAULT_PUSH_URL);
    // 显式配了总控：走总控，内置入口不插手。
    assert.equal(effectivePushUrlOf({ instanceId: 'inst-1', controlUrl: CONTROL }), '');
    // 显式配了推送服务：以它为准。
    assert.equal(effectivePushUrlOf({ instanceId: 'inst-1', pushUrl: PUSH }), PUSH);
  });
});

test('自举：换到凭据就写回 state 并落盘，地址一并固化', async () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_PUSH_SEND_KEY: undefined, DSH_CONTROL_URL: undefined, DSH_PUSH_DEFAULT_URL: undefined }, async () => {
    // 默认入口已空（2026-12-27 起推送默认关闭）：自举必须有显式入口才谈得上「换凭据」。
    const state = { instanceId: 'inst-1', pushUrl: PUSH };
    const calls = [];
    let saved = 0;
    const fetchImpl = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ registerKey: 'reg-1', sendKey: 'send-1' }),
      };
    };
    const outcome = await ensurePushCredentials({ state, fetchImpl, save: () => { saved += 1; } });
    assert.equal(outcome, 'registered');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${PUSH}${PUSH_PATH_PREFIX}/v1/instances/register`);
    assert.equal(calls[0].body.instanceId, 'inst-1');
    assert.ok(calls[0].body.secret.length >= 32, '秘密由本机生成');
    assert.equal(saved, 1);
    // 落进 state 的四格：地址、秘密、两把 key。
    assert.equal(state.pushUrl, PUSH);
    assert.equal(state.pushSendKey, 'send-1');
    assert.equal(state.pushRegisterKey, 'reg-1');
    assert.equal(state.pushSecret, calls[0].body.secret);
    // 换完之后：发送目标与下发手机的格子都能用了。
    assert.equal(pushSendTargetOf(state).via, 'push');
    assert.deepEqual(pushSnapshotOf(state), { url: `${PUSH}${PUSH_PATH_PREFIX}`, registerKey: 'reg-1' });
  });
});

test('自举：已经有 key 就什么都不做', async () => {
  withEnv({ DSH_PUSH_SEND_KEY: undefined }, async () => {
    let called = 0;
    const outcome = await ensurePushCredentials({
      state: { instanceId: 'inst-1', pushUrl: PUSH, pushSendKey: 'send-1' },
      fetchImpl: async () => { called += 1; return { ok: true, status: 200, json: async () => ({}) }; },
    });
    assert.equal(outcome, 'ready');
    assert.equal(called, 0);
  });
});

test('自举：409 是配置级的（号被占了），换别的失败可重试', async () => {
  withEnv({ DSH_PUSH_SEND_KEY: undefined }, async () => {
    const taken = await ensurePushCredentials({
      state: { instanceId: 'inst-1', pushUrl: PUSH },
      fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({}) }),
    });
    assert.equal(taken, 'taken');
    const failing = await ensurePushCredentials({
      state: { instanceId: 'inst-1', pushUrl: PUSH },
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    assert.equal(failing, 'failed-503');
    const boom = await ensurePushCredentials({
      state: { instanceId: 'inst-1', pushUrl: PUSH },
      fetchImpl: async () => { throw new Error('offline'); },
    });
    assert.equal(boom, 'error');
  });
});

test('自举：重复换用同一枚秘密（恢复路径），不会每次生成新的', async () => {
  withEnv({ DSH_PUSH_SEND_KEY: undefined }, async () => {
    const secrets = [];
    const fetchImpl = async (_url, init) => {
      secrets.push(JSON.parse(init.body).secret);
      return { ok: false, status: 503, json: async () => ({}) };
    };
    const state = { instanceId: 'inst-1', pushUrl: PUSH, pushSecret: 'kept-secret-value-0123456789abcdef' };
    await ensurePushCredentials({ state, fetchImpl });
    assert.equal(secrets[0], 'kept-secret-value-0123456789abcdef');
  });
});

test('自举的重试：网络失败会再来，taken 直接收摊', async () => {
  withEnv({ DSH_PUSH_SEND_KEY: undefined }, async () => {
    const schedule = [];
    const stop = startPushBootstrap({
      state: { instanceId: 'inst-1', pushUrl: PUSH },
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      schedule: (fn, ms) => { schedule.push({ fn, ms }); return schedule.length; },
      cancel: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(schedule.length, 1, '失败后安排下一次');
    assert.equal(schedule[0].ms, 30_000);
    stop();

    const takenSchedule = [];
    const stopTaken = startPushBootstrap({
      state: { instanceId: 'inst-1', pushUrl: PUSH },
      fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({}) }),
      schedule: (fn, ms) => { takenSchedule.push(ms); return 1; },
      cancel: () => {},
      warn: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(takenSchedule.length, 0, '号被占了再重试也没用');
    stopTaken();
  });
});

test('默认关闭：不配就一个请求都不发、也不取凭据', async () => {
  withEnv({ DSH_PUSH_URL: undefined, DSH_PUSH_SEND_KEY: undefined, DSH_PUSH_REGISTER_KEY: undefined, DSH_CONTROL_URL: undefined, DSH_PUSH_DEFAULT_URL: undefined }, async () => {
    const state = { instanceId: 'inst-1' };
    assert.equal(effectivePushUrlOf(state), '', '没有默认入口');
    assert.equal(pushSendTargetOf(state), null, '没有发送目标');
    assert.equal(pushSnapshotOf(state), null, '没有下发给手机的格子');
    let called = 0;
    const outcome = await ensurePushCredentials({
      state,
      fetchImpl: async () => { called += 1; return { ok: true, status: 200, json: async () => ({}) }; },
    });
    assert.equal(outcome, 'disabled');
    assert.equal(called, 0, '不取凭据 —— 一个请求都不发');
    assert.equal(state.pushSendKey, undefined);
  });
});

test('已下线的推送入口：按主机名识别，大小写、末尾点、路径都不影响，别的域名不误伤', () => {
  assert.equal(isRetiredPushUrl('https://aihub-app-push.uxu.me'), true);
  assert.equal(isRetiredPushUrl('https://AIHUB-APP-PUSH.uxu.me./p/old'), true);
  assert.equal(isRetiredPushUrl('https://aihub-app-push.uxu.me.evil.test'), false);
  assert.equal(isRetiredPushUrl('https://push.test'), false);
  assert.equal(isRetiredPushUrl('not a url'), false);
  assert.equal(isRetiredPushUrl(''), false);
});

test('清理已下线入口：入口、两把 key 与自举秘密一并清空，别的配置不动', () => {
  const state = {
    instanceId: 'inst-1', relayUrl: 'wss://relay.test', controlUrl: 'https://control.test',
    pushUrl: 'https://aihub-app-push.uxu.me', pushSendKey: 'send-old', pushRegisterKey: 'reg-old', pushSecret: 'secret-old',
  };
  assert.equal(clearRetiredPushConfig(state), true);
  assert.deepEqual(
    { pushUrl: state.pushUrl, pushSendKey: state.pushSendKey, pushRegisterKey: state.pushRegisterKey, pushSecret: state.pushSecret },
    { pushUrl: '', pushSendKey: '', pushRegisterKey: '', pushSecret: '' },
  );
  assert.equal(state.instanceId, 'inst-1');
  assert.equal(state.relayUrl, 'wss://relay.test');
  assert.equal(state.controlUrl, 'https://control.test');

  const healthy = { pushUrl: 'https://push.test', pushSendKey: 'send-live', pushRegisterKey: 'reg-live', pushSecret: 'secret-live' };
  const snapshot = JSON.stringify(healthy);
  assert.equal(clearRetiredPushConfig(healthy), false, '自建 / 新服务的配置不许碰');
  assert.equal(JSON.stringify(healthy), snapshot);
});

test('已下线的推送入口不再算配置：不设发送目标、不下发凭据、不复用旧 key，哪怕状态还没迁移', async () => {
  const clean = { DSH_PUSH_URL: undefined, DSH_PUSH_SEND_KEY: undefined, DSH_PUSH_REGISTER_KEY: undefined, DSH_CONTROL_URL: undefined, DSH_PUSH_DEFAULT_URL: undefined };
  let outcome;
  withEnv(clean, () => {
    const stale = {
      instanceId: 'inst-1', pushUrl: 'https://aihub-app-push.uxu.me',
      pushSendKey: 'send-old', pushRegisterKey: 'reg-old', pushSecret: 'secret-old',
    };
    assert.equal(pushBaseUrlOf(stale), '');
    assert.deepEqual(pushKeysOf(stale), { sendKey: '', registerKey: '', secret: '' }, '旧凭据一并作废');
    assert.equal(effectivePushUrlOf(stale), '');
    assert.equal(pushConfiguredOf(stale), false, '不能把退役入口当成已配置，否则每轮收尾都会再发通知');
    assert.equal(pushSendTargetOf(stale), null);
    assert.equal(pushSnapshotOf(stale), null);
    outcome = ensurePushCredentials({ state: stale, fetchImpl: async () => { throw new Error('不该发请求'); } });
    assert.equal(stale.pushUrl, 'https://aihub-app-push.uxu.me', '读函数不改调用方的状态，落盘清理交给读盘迁移');
  });
  assert.equal(await outcome, 'disabled', '自举也不该去取凭据');
  withEnv({ ...clean, DSH_PUSH_URL: 'https://aihub-app-push.uxu.me/' }, () => {
    assert.equal(pushBaseUrlOf({}), '', '环境变量指到已下线入口也不打');
    assert.equal(effectivePushUrlOf({}), '');
  });
  withEnv({ ...clean, DSH_PUSH_DEFAULT_URL: 'https://aihub-app-push.uxu.me' }, () => {
    assert.equal(effectivePushUrlOf({}), '', '内置默认入口的覆盖值同样不接受已下线主机');
  });
});
