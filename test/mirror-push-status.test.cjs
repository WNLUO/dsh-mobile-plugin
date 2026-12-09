// 2026-12-08：在线推送出口可能先过封清单封装，仍须先推后广播。
// 2026-12-04：陈旧清除纳入整个「未推送」家族，并钉住真推送成功闸门与真失败保留。
// 清单独立推进后仍保持记账、离线短路与推送成功再广播的约束。
// Source-contract tests for mirror push accounting and failure outcomes.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')

// /api/relay/status 的 mirror 字段是判断「镜像是否还在更新」的唯一抓手。
// 曾出现两类谎报：后台队列推送完全不记账（明明在推、pushedAt 不动），
// 以及快照构建失败时静默 return（镜像已冻结却毫无信号）。
// 这里用源码契约把「所有推送路径都必须记账」钉死，防止再被绕开。
// 推送调度器已抽到 lib/mirror/pusher.cjs（index.js 只剩装配与两行 ctx.effect）。
const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mirror', 'pusher.cjs'), 'utf8')

const countOf = (needle) => SOURCE.split(needle).length - 1

test('镜像推送只有一个出口，且该出口负责记账', () => {
  assert.equal(countOf('getSidecar().pushSync('), 1, '出现绕过记账的直接 pushSync 调用')
  const wrapper = SOURCE.indexOf('const pushMirrorPayload =')
  assert.notEqual(wrapper, -1, '缺少 pushMirrorPayload 包装')
  const callSite = SOURCE.indexOf('getSidecar().pushSync(')
  assert.ok(callSite > wrapper, 'pushSync 调用不在 pushMirrorPayload 内')
  assert.ok(SOURCE.includes('recordMirrorPush(false, error instanceof Error'), '包装器失败未记账')
  assert.ok(SOURCE.includes('recordMirrorPush(true, null)'), '包装器成功未记账')
})

test('镜像推送状态只在 recordMirrorPush 内写入', () => {
  const declaration = countOf('let mirrorPushAt =')
  assert.equal(declaration, 1, '缺少 mirrorPushAt 声明')
  const assignments = countOf('mirrorPushAt =') - declaration
  assert.equal(assignments, 1, 'mirrorPushAt 被多处直接赋值，状态可被绕过')
  assert.ok(SOURCE.includes('const recordMirrorPush = (ok, error) => {'), '缺少 recordMirrorPush')
})

test('三条推送路径都记账（成功、失败、跳过）', () => {
  // 会话路径的推送体是 pushSessionNow；它先进入全局调度槽，再运行 async 回调。
  // pushSessionImmediately 只是单飞门（见 mirror-push-coalescing.test.cjs）。
  const bodyOf = (fn) => {
    const start = SOURCE.indexOf(`const ${fn} =`)
    assert.notEqual(start, -1, `缺少 ${fn}`)
    const asyncStart = SOURCE.indexOf('async ', start)
    assert.notEqual(asyncStart, -1, `${fn} 缺少 async 实现`)
    const endMarker = '\n  };'
    const end = SOURCE.indexOf(endMarker, asyncStart)
    assert.notEqual(end, -1, `${fn} 函数边界无法识别`)
    return SOURCE.slice(asyncStart, end)
  }
  for (const fn of ['pushSessionNow', 'pushMirror', 'processBgQueue']) {
    const body = bodyOf(fn)
    assert.ok(
      body.includes('pushMirrorPayload(') || body.includes('recordMirrorPush('),
      `${fn} 没有任何记账调用`,
    )
  }
  // 跳过分支的阻断理由现在是变量（guardWorkspaces 的返回值），不能再靠数引号里的
  // 字面量，改成逐个函数核对：每条推送路径在「快照不可用」时都必须调 recordMirrorPush
  // 报失败。绑定到函数体比在全文件里数出现次数更严——谁漏了记账会直接定位到那个函数。
  for (const fn of ['pushSessionNow', 'pushMirror', 'processBgQueue']) {
    const body = bodyOf(fn)
    assert.ok(
      /recordMirrorPush\(false,/.test(body),
      `${fn} 的跳过分支没有记账（静默 return 会让镜像冻结无声）`,
    )
  }
  const skips = SOURCE.match(/recordMirrorPush\(false, [^)]*未推送/g) || []
  assert.ok(skips.length >= 1, '跳过理由未透出「未推送」，运维看不出镜像为何冻住')
  assert.ok(SOURCE.includes("const TUNNEL_OFFLINE_ERROR = '隧道未连接，镜像未推送'"), '隧道断线理由提成常量后仍要保留「未推送」字样')
})

test('status() 暴露的镜像字段来自记账器', () => {
  // 状态视图已挪到 lib/relay/status.js，镜像三字段由 getMirrorPush() 取值器喂进来。
  const status = fs.readFileSync(path.join(__dirname, '..', 'lib', 'relay', 'status.js'), 'utf8');
  assert.ok(
    status.includes('mirror: { pushedAt: mirrorPush.pushedAt || 0, ok: mirrorPush.ok, error: mirrorPush.error }'),
    'status() 未暴露推送状态',
  );
  assert.ok(
    /getMirrorPush:\s*mirrorPushView/.test(
      fs.readFileSync(path.join(__dirname, '..', 'lib', 'mirror', 'pusher.cjs'), 'utf8'),
    ),
    '推送调度器必须用取值器把镜像记账喂给状态视图',
  );
  // 取值器把「上次推送的结果」投影成「当前状态」：隧道已恢复、且确实成功推过一轮时，
  // 断线 / 快照不可用这类「未推送」瞬时旧文案不再代表现在，真失败仍原样挂着。
  const pusherSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mirror', 'pusher.cjs'), 'utf8');
  const start = pusherSrc.indexOf('const mirrorPushView = () => {');
  assert.notEqual(start, -1, '缺少镜像状态投影');
  const body = pusherSrc.slice(start, pusherSrc.indexOf('\n  };', start)) + '\n  };';
  const state = {
    tunnelConnected: () => true,
    isTransientPushError: (e) => typeof e === 'string' && e.includes('未推送'),
    mirrorRealPushOk: true,
    mirrorPushAt: 123, mirrorPushOk: false, mirrorPushError: '隧道未连接，镜像未推送',
    mirrorBodySkipCount: 0, mirrorBodySkipReason: null,
    mirrorListSessions: 0, mirrorListActiveSessions: 0, mirrorListSubagents: 0, mirrorListAt: 0,
  };
  const project = new Function(...Object.keys(state), `${body}\nreturn mirrorPushView();`);
  const view = project(...Object.values(state));
  assert.equal(view.ok, null, '隧道已连且推成功过时不能继续报上次的瞬时失败');
  assert.equal(view.error, null, '旧错误不该继续挂在面板上');
  assert.equal(view.pushedAt, 123, '记账时刻不能被抹掉');
  state.tunnelConnected = () => false;
  assert.equal(project(...Object.values(state)).error, '隧道未连接，镜像未推送', '隧道仍断时如实报');
  state.tunnelConnected = () => true;
  // 「本次未推送」这一族（快照不可用 / 响应不可用）同样是瞬时旧文案，纳入陈旧清除。
  for (const transient of ['工作区 快照不可用，本次未推送', 'sessions 快照不可用，本次未推送', 'sessions 响应不可用，本次未推送']) {
    state.mirrorPushError = transient;
    assert.equal(project(...Object.values(state)).error, null, `推成功后应清掉：${transient}`);
  }
  // 闸门一：没确认过真推送成功，瞬时文案仍是真实现状，不能清。
  state.mirrorPushError = '隧道未连接，镜像未推送';
  state.mirrorRealPushOk = false;
  assert.equal(project(...Object.values(state)).error, '隧道未连接，镜像未推送', '没推成功过时不能清');
  state.mirrorRealPushOk = true;
  // 闸门二：真失败（pushSync 抛错 / timeout）文字里没有「未推送」，一律保留。
  state.mirrorPushError = 'push timeout';
  assert.equal(project(...Object.values(state)).error, 'push timeout', '真失败不该被清');
  state.mirrorPushError = 'internal server error';
  assert.equal(project(...Object.values(state)).error, 'internal server error', '非瞬时错误不该被清');
  // 变异证明：去掉「确实推成功过」闸门、去掉「瞬时文案」判据，分别让该清的清不动/不该清的被清。
  const withoutRealGate = body.replace('tunnelConnected() && mirrorRealPushOk && isTransientPushError(mirrorPushError)', 'tunnelConnected() && isTransientPushError(mirrorPushError)');
  assert.notEqual(withoutRealGate, body, '变异点：真推送闸门');
  const mutatedA = new Function(...Object.keys(state), `${withoutRealGate}\nreturn mirrorPushView();`);
  state.mirrorPushError = '隧道未连接，镜像未推送';
  state.mirrorRealPushOk = false;
  assert.equal(mutatedA(...Object.values(state)).error, null, '变异后应把没推成功过也清掉（守卫因此转红）');
  const withoutTransient = body.replace('tunnelConnected() && mirrorRealPushOk && isTransientPushError(mirrorPushError)', 'tunnelConnected() && mirrorRealPushOk');
  assert.notEqual(withoutTransient, body, '变异点：瞬时文案判据');
  const mutatedB = new Function(...Object.keys(state), `${withoutTransient}\nreturn mirrorPushView();`);
  state.mirrorPushError = 'push timeout';
  state.mirrorRealPushOk = true;
  assert.equal(mutatedB(...Object.values(state)).error, null, '变异后真失败也被清掉（守卫因此转红）');
  // 源码契约：闸门必须真由推成功的记账置位，判重跳过（带文字）不算。
  assert.ok(SOURCE.includes('if (ok === true && !error) mirrorRealPushOk = true'), '真推送成功才置闸门');
  assert.ok(SOURCE.includes('const isTransientPushError = (error) => typeof error === \'string\' && error.includes(\'未推送\')'), '瞬时文案判据');
  // 「正文缺失、清单照推」是与「镜像还在不在更新」**分开**的诊断字段：把它并进
  // ok/pushedAt 就会重现 0.1.51 的误判（一次正文缺失把成功的清单推送翻成失败，
  // mirror.ok 长期 false，看的人以为镜像死了）。这里钉住两者没有混在一个布尔里。
  const pusher = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mirror', 'pusher.cjs'), 'utf8');
  assert.ok(/skippedBodies: mirrorBodySkipCount, skipReason: mirrorBodySkipReason/.test(pusher), '缺少正文缺失的独立诊断字段');
  const skippedStart = pusher.indexOf('const recordMirrorPushSkipped =');
  const skipped = pusher.slice(skippedStart, skippedStart + 260);
  assert.ok(skippedStart !== -1 && !/mirrorPushOk|mirrorPushAt/.test(skipped), '正文缺失不许改写 ok/pushedAt');
})

// 隧道没连上时，sidecar 的 `/tunnel/send` 一律回 503 tunnel not connected。
// 旧实现不判状态照推：bgTimer 每 500ms 完整构建一次会话快照再撞 503，宿主日志
// 被「sidecar facade request failed: 503」刷屏（实测 20s 涨 2.6KB、约 2 行/秒），
// 而手机侧一条镜像都收不到。这里把「先看权威状态再推」钉死。
test('隧道未连接时镜像推送先短路，不请求也不刷屏', () => {
  // 权威判定随生命周期一起搬到了 lib/sidecar-lifecycle.cjs；这里只要求推送侧**用它**。
  const LIFECYCLE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sidecar-lifecycle.cjs'), 'utf8')
  assert.ok(
    LIFECYCLE.includes("const tunnelConnected = () => sidecarSnapshot?.tunnel?.state === 'connected'"),
    '缺少 tunnelConnected 权威状态判定',
  )
  assert.ok(SOURCE.includes('tunnelConnected'), '推送侧必须先问权威状态再动手')
  const wrapper = SOURCE.indexOf('const pushMirrorPayload =')
  assert.notEqual(wrapper, -1, '缺少 pushMirrorPayload')
  const body = SOURCE.slice(wrapper, SOURCE.indexOf('\n  }', wrapper))
  const gate = body.indexOf('if (!tunnelConnected())')
  const send = body.indexOf('getSidecar().pushSync(')
  assert.notEqual(gate, -1, 'pushMirrorPayload 没有按隧道状态短路')
  assert.ok(send > gate, '短路必须发生在 pushSync 之前')
  assert.ok(
    body.includes('recordMirrorPush(false, TUNNEL_OFFLINE_ERROR)'),
    '短路路径未记账（镜像冻结会无声）',
  )
})

test('后台队列 tick 在「隧道未连接且没人在听变更信号」时早退', () => {
  const start = SOURCE.indexOf('const processBgQueue = async')
  assert.notEqual(start, -1, '缺少 processBgQueue')
  const body = SOURCE.slice(start, SOURCE.indexOf('\n  };', start))
  // 早退条件多了「有没有人在听变更信号」这一半：隧道断着但手机仍连着 SSE 时，
  // 这个 tick 仍然要构建清单、判定 revision 变化并广播 —— 手机因此不必靠 60s 兜底轮询
  // 才能发现「会话跑完了」。没有人听才保留原来的空转早退（省构建、也避免每 tick 记一次假故障）。
  const gate = body.indexOf('if (!online && !listSignal.watching()) return;')
  const busy = body.indexOf('bgQueueBusy = true')
  assert.notEqual(gate, -1, 'processBgQueue 没有按「隧道状态 + 有没有观众」早退')
  assert.ok(gate < busy, '早退必须发生在置忙/构建快照之前')
  assert.ok(!body.includes('sidecar.pushSync('), 'processBgQueue 不应绕过 pushMirrorPayload 直接推送')
  // 离线但有人听：只广播、不推送也不记账（否则 500ms 一条假故障）。
  const offline = body.indexOf('if (!online) {')
  assert.notEqual(offline, -1, '离线分支必须显式分流，不能顺手把推送状态记成失败')
  assert.ok(offline < body.indexOf('await pushListSnapshot()'), '离线分支必须在推送之前返回')
  // 清单独立推进：在线广播由唯一发送出口负责，不能在后台正文轮次末尾提前广播。
  assert.equal((body.match(/announceSessionsRevision\(/g) || []).length, 1, '后台轮次只有离线分支可直接广播')
  const wrapper = SOURCE.indexOf('const pushMirrorPayload =')
  const sendBody = SOURCE.slice(wrapper, SOURCE.indexOf('\n  }', wrapper))
  // 2026-12-08：出口可能先把 payload 过一遍 sealMirrorPayload，匹配调用本身即可。
  const send = sendBody.search(/await getSidecar\(\)\.pushSync\(/)
  const announce = sendBody.lastIndexOf('announceSessionsRevision(')
  assert.ok(send !== -1 && announce > send, '在线路径必须先推镜像、后广播信号')
})

test('清单变更信号只有一个出口，且必须同时丢掉本地列表缓存', () => {
  const start = SOURCE.indexOf('const announceSessionsRevision = (')
  assert.notEqual(start, -1, '缺少 announceSessionsRevision')
  const body = SOURCE.slice(start, SOURCE.indexOf('\n  };', start))
  assert.ok(body.includes('listSignal.bump(revision)'), '缺少信号广播')
  // 快照优先之后，drop 还要带上这次的新 revision：快照已经被摘要帧推到同一 revision 时
  // 不该再逼一次全量；对不上才失效（见 session-cache.js 的 dropSessionListCache）。
  assert.ok(body.includes('dropSessionListCache(ctx, undefined, revision)'),
    '广播前必须丢掉 /sessions 那层 10s 缓存，并把新 revision 交给快照判断')
  assert.ok(
    !body.includes('invalidateSessionList('),
    '必须用 drop 而不是 invalidate：后者抬 completion generation，会让 completed/红点永远不亮',
  )
  // 基准只在真正广播时前移：失败路径不该消耗掉一次变更。
  assert.ok(
    body.indexOf('lastSignalRevision = revision') > body.indexOf('if (!revision || revision === lastSignalRevision) return false'),
    '基准必须在幂等判定之后才前移',
  )
  assert.equal(countOf('listSignal.bump('), 1, '信号广播被多处调用，幂等与缓存丢弃会分叉')
})
