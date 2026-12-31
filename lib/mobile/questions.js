// 2026-12-26：卡片结算后通知推送出口忘掉这张卡，别再重放成幽灵通知。
// 2026-12-31：建卡与结算 bump 交互信号，让 /monitor 长轮询立刻醒来，不再等满 20 秒。
// 2026-12-22：宿主给授权加了等待上限（Computer Use rc.3 起默认 30 秒），到点撤销那一问时结算帧带 expired，手机说明白卡为什么没了。
// 2026-12-19：Computer Use 授权卡（intent.kind='approval'）随卡转发本地化题面/说明、拒绝、记住与应用名，手机画成授权卡而不是选择题。
// 2026-12-16：题目详情补 detailFormat 与 links 的透传，手机卡面按可选字段渲染。
// 2026-12-12：手机回执丢了他会再点一次；同一道题同一份答案重发按已接收回，不再回 409。
// 2026-12-01：换代/卸载时把挂起提问按 ASK_ABORTED 取消，别让宿主误判成 provider 故障。
'use strict';

/**
 * 手机端提问桥（DSH 0.2.x）：`ask_user_question` 与「计划评审」。
 *
 * 0.2.x 删掉了 apiProxy，提问只剩一个进程内 waterfall 钩子 `user-questions/request`，帧级
 * rpcId 随之消失，手机既收不到卡片、也没有能回传的 id。这里按新形状补起来，App 契约不变：
 * prepend 钩子、自己铸 rpcId 推卡、`/question/respond` 找到挂起项把回答交回钩子。
 *
 * 钩子必须 prepend：宿主的转发器在桌面窗口开着时会一直等桌面回答、不调用 `next()`。下游
 * 总是拿到请求，桌面那张卡与手机那张同时存在，谁先答用谁的，落定后广播 `question/resolved`。
 *
 * 「计划评审」不走另一条通道：`exit_plan_mode` 就是拿 `ctx.userQuestions.ask()` 问的
 * （`intent.kind='plan-review'`，detail 是计划正文），这道桥同时修好它。
 */

const { randomUUID } = require('node:crypto');
const { sendJson, readJsonBody } = require('../shared/http-util');
const { cancelForwardedRequests } = require('./host-bridge/transport.js');
const { anyApprover } = require('./permissions.js');
const { credentialsEntry } = require('../shared/credentials-entry.js');
const { interactionSignal } = require('../shared/interaction-signal.js');

/**
 * 这台电脑上还有没有能答提问的设备（approve 位）。只读档设备收到的提问卡点了必然 403，所以
 * 一台能答的都没有时桥不建卡也不推送。读凭据出错时按「有」处理，见 permissions.anyApprover。
 */
function canShowCards() {
  try {
    return anyApprover(credentialsEntry());
  } catch {
    return true;
  }
}

/** sessionId → Set<sink>：正在看这个会话的手机连接（每条 SSE 一个 sink）。 */
const watchers = new Map();
/** rpcId → entry：回答时按它定位。 */
const entries = new Map();
/** sessionId → entry[]（保序）：接入时补发、摘要里数待处理。 */
const bySession = new Map();
/**
 * rpcId → {sessionId, questions, answers}：已经结算过的作答。
 *
 * 回执在半路丢了但答案已经交回宿主时，手机会再点一次；那道题此刻已经不在挂起表里，
 * 再走旧通道只会得到 409，用户看着就像第一次白点了。这里按同一道题同一份答案认重发。
 * 只留最近一批，避免长驻进程里无限攒已答的题。
 */
const settledAnswers = new Map();
const REPLAY_LEDGER_LIMIT = 200;
/**
 * 交互卡通知出口。由装配层经 `installQuestionBridge` 或 `setPushNotifier` 注入；没注入就不推。
 * 装入时机可能早于 sidecar 就绪，注入的是个晚绑定壳，所以这里只存不判空。
 */
let pushNotifier = null;
function setPushNotifier(fn) {
  pushNotifier = typeof fn === 'function' ? fn : null;
}

/**
 * 结算后告诉推送出口：这张卡已经有结论，盘上同卡条目别再重放。
 *
 * 出口可能在桥装上之后才注入（晚绑定壳），也可能一直没装：没有 `forgetCard` 就安静跳过，
 * 结算本身不许因为推送这一侧出问题而失败。
 */
function forgetSettledCard(entry) {
  if (!pushNotifier || typeof pushNotifier.forgetCard !== 'function') return;
  try {
    pushNotifier.forgetCard(entry.sessionId, entry.rpcId);
  } catch { /* 推送出口自己的问题不影响结算 */ }
}

function watcherCount(sessionId) {
  const set = watchers.get(sessionId);
  return set ? set.size : 0;
}

function openEntries(sessionId) {
  const list = bySession.get(sessionId);
  return list ? list.filter((entry) => !entry.settled) : [];
}

/**
 * 卡片的 `intent`：只带「这是什么」与要画出来的那几格。
 *
 * `dsh-plan-mode` 的 `exit_plan_mode` 也是走 `ctx.userQuestions.ask()` 提问的，问题带
 * `intent:{kind:'plan-review', approve:'允许执行', callId}`。手机要靠 kind 把它渲染成
 * 「计划待审」接管卡而不是一张普通选择题；callId 是宿主的内部句柄，**不许**跟着外泄。
 * 没有 intent（或 kind 不合法）时返回 undefined，调用方据此不往卡里塞空对象。
 *
 * Computer Use 的两个授权（`cua-app-access` / `cua-system-input`）同样走提问通道，intent 里
 * 除了 approve 还带拒绝标签、记住选择的两个标签、应用名与图标、以及宿主已翻好的多语言题面/
 * 说明。手机要把它们画成与桌面同形的授权卡（见 app 的 CuaApprovalCard）：只转发这几格，
 * 宿主其它内部键仍然一律不转。
 */
/** 展示文案的 locale 键：只认 en / zh-Hans 这类，别的键不往手机上带。 */
const DISPLAY_LOCALE = /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/;
/** 应用图标只转发手机 Image 能直接渲染的 data URL（本机路径 / 句柄在手机上取不到）。 */
const ICON_DATA_URL = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i;

/** 非空字符串（去掉首尾空白后）；别的类型一律当没给。 */
function textOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 多语言文案表：只留「合法 locale → 非空字符串」，其它字段一律不转。 */
function localeTextsOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const texts = {};
  for (const [locale, text] of Object.entries(value)) {
    if (!DISPLAY_LOCALE.test(locale)) continue;
    const trimmed = textOf(text);
    if (trimmed === undefined) continue;
    texts[locale] = trimmed;
  }
  return Object.keys(texts).length > 0 ? texts : undefined;
}

/** 宿主给授权卡的多语言题面 / 说明：整表转发，手机按当前界面语言取。 */
function displayOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const question = localeTextsOf(value.question);
  const detail = localeTextsOf(value.detail);
  if (question === undefined && detail === undefined) return undefined;
  return {
    ...(question === undefined ? {} : { question }),
    ...(detail === undefined ? {} : { detail }),
  };
}

function intentOf(question) {
  const intent = question && question.intent;
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return undefined;
  const kind = typeof intent.kind === 'string' ? intent.kind.trim() : '';
  if (!kind) return undefined;
  const approve = textOf(intent.approve);
  const out = { kind, ...(approve === undefined ? {} : { approve }) };
  // 除授权卡之外的类型只带 kind 与 approve：内部句柄（如计划评审的 callId）不许跟着外泄。
  if (kind !== 'approval') return out;
  const reject = textOf(intent.reject);
  if (reject !== undefined) out.reject = reject;
  const remember = intent.remember;
  if (remember && typeof remember === 'object' && !Array.isArray(remember)) {
    const allow = textOf(remember.approve);
    const deny = textOf(remember.reject);
    if (allow !== undefined && deny !== undefined) out.remember = { approve: allow, reject: deny };
  }
  const subject = intent.subject;
  if (subject && typeof subject === 'object' && !Array.isArray(subject)) {
    const name = textOf(subject.name);
    const icon = typeof subject.icon === 'string' && ICON_DATA_URL.test(subject.icon) ? subject.icon : undefined;
    if (name !== undefined) out.subject = { name, ...(icon === undefined ? {} : { icon }) };
  }
  const display = displayOf(intent.display);
  if (display !== undefined) out.display = display;
  return out;
}

/**
 * 卡片帧。形状严格照 App `streamFrame.ts` 认的那一种：**帧级 rpcId** + 顶层
 * `sessionId` + `questions`（每题至少 `id` 与 `question` 两个字符串）。
 * 只转发 App 认识的字段；`intent` 按 `intentOf` 收紧，宿主的其它内部键
 * （如 `intent` 里的 callId）不外泄。
 */
function cardFrame(entry) {
  return {
    type: 'question/requested',
    sessionId: entry.sessionId,
    rpcId: entry.rpcId,
    questions: entry.questions.map((question) => {
      const intent = intentOf(question);
      return {
        id: question.id,
        question: question.question,
        ...(question.header ? { header: question.header } : {}),
        ...(question.detail ? { detail: question.detail } : {}),
        ...(question.detailFormat === 'code' || question.detailFormat === 'diff'
          ? { detailFormat: question.detailFormat }
          : {}),
        ...(Array.isArray(question.links) ? { links: question.links } : {}),
        ...(question.options ? { options: question.options } : {}),
        ...(question.multiSelect ? { multiSelect: question.multiSelect } : {}),
        ...(intent ? { intent } : {}),
      };
    }),
  };
}

/**
 * 结算帧。App 按 `questionRpcId` 比对后清掉面板（`streamFrame.ts` 的
 * `question/resolved` 分支），所以这里必须带上本桥铸的那个 rpcId。
 */
function resolvedFrame(entry) {
  return {
    type: 'question/resolved',
    sessionId: entry.sessionId,
    questionRpcId: entry.rpcId,
    // 宿主自己设了等待上限（Computer Use 从 rc.3 起默认 30 秒），到点它把这一问撤了。
    // 手机只看到卡消失、没有任何原因，会当成「没有按钮可点」——所以把这一点单独带出去。
    ...(entry.expired ? { expired: true } : {}),
  };
}

function broadcast(sessionId, frame) {
  const set = watchers.get(sessionId);
  if (!set) return;
  for (const sink of set) {
    // 单条连接写失败（客户端正好走了）不影响别的手机拿到这张卡。
    try { sink(frame); } catch { /* ignore */ }
  }
}

function pushCard(entry) {
  if (entry.settled) return;
  // 没有能答提问的设备时不建卡也不推送（点下去必然 403），见 `canShowCards`。
  if (!canShowCards()) return;
  if (watcherCount(entry.sessionId) > 0) broadcast(entry.sessionId, cardFrame(entry));
  // 没人看也要推：手机在后台 / 被杀时这张卡到不了，只能靠系统通知把人叫回来。
  // 只推「已绑上钩子 = 答得动」的卡，避免用户点进来是一条必然 409 的死卡。
  if (entry.bound && pushNotifier) {
    try { pushNotifier(entry.sessionId, cardFrame(entry)); } catch { /* 推送失败不影响建卡 */ }
  }
}

function entryFor(sessionId, request) {
  const entry = {
    // rpcId 是本桥自己铸的：0.2.x 的宿主不再提供任何可作答的帧级 id，而 App 只认带 rpcId 的帧。
    rpcId: `m-${randomUUID()}`,
    sessionId,
    callId: request && request.wait && typeof request.wait.callId === 'string' ? request.wait.callId : undefined,
    questions: Array.isArray(request && request.questions) ? request.questions : [],
    bound: false,
    settled: false,
    signalReason: null,
    expired: false,
    wait: null,
    release: null,
  };
  entry.wait = new Promise((resolve) => { entry.release = resolve; });
  entries.set(entry.rpcId, entry);
  let list = bySession.get(sessionId);
  if (!list) { list = []; bySession.set(sessionId, list); }
  list.push(entry);
  return entry;
}

/**
 * 结算一条挂起项：撤下挂起项、让手机收卡、唤醒等待中的钩子。
 * `answers` 有值 = 手机给了答案；null = 手机这条路没结论（被取消 / 别人先答了）。
 */
function settle(entry, answers) {
  if (entry.settled) return false;
  entry.settled = true;
  forgetSettledCard(entry);
  if (answers) {
    // 账本只用来认「同一道题同一份答案」的重发：题目只留 id，别把授权卡的图标
    // （宿主给到 64KB）和八门语言的说明一直攥在进程里。
    settledAnswers.set(entry.rpcId, {
      sessionId: entry.sessionId,
      questions: entry.questions.map((question) => ({ id: question && question.id })),
      answers,
    });
    if (settledAnswers.size > REPLAY_LEDGER_LIMIT) settledAnswers.delete(settledAnswers.keys().next().value);
  }
  entries.delete(entry.rpcId);
  const list = bySession.get(entry.sessionId);
  if (list) {
    const index = list.indexOf(entry);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) bySession.delete(entry.sessionId);
  }
  entry.release({ answers });
  broadcast(entry.sessionId, resolvedFrame(entry));
  interactionSignal.bump(entry.sessionId);
  return true;
}

/**
 * 手机接上/离开某条会话流。接入时补发仍然可作答的卡；断开只摘掉这一个 sink —— 挂起项本身
 * 继续等（用户可能马上就回来），由宿主的 signal 中止或别人答掉来收尾。
 */
function attachSession(sessionId, sink) {
  let set = watchers.get(sessionId);
  if (!set) { set = new Set(); watchers.set(sessionId, set); }
  set.add(sink);
  if (canShowCards()) {
    for (const entry of openEntries(sessionId)) {
      if (entry.bound) { try { sink(cardFrame(entry)); } catch { /* ignore */ } }
    }
  }
  return () => {
    set.delete(sink);
    if (set.size === 0) watchers.delete(sessionId);
  };
}

/**
 * 这条会话此刻挂着的提问卡（形状与推送帧一字不差），没有就 undefined。
 *
 * 给 `/monitor` 用：手机回前台时可以**先问原生要这张卡**，不必等流重新接上。挂起项本来
 * 只在进程内、推送只有「接入补发」那一次，回前台那条重连一旦落空卡就缺到下次重进对话；
 * 让后台轮询顺手把卡的内容带回去，这条缺口才补得上。
 */
function pendingCardOf(sessionId) {
  if (!canShowCards()) return undefined;
  for (const entry of openEntries(sessionId)) {
    if (entry.bound) return cardFrame(entry);
  }
  return undefined;
}

/** 会话摘要里的待处理标记（0.2.x 的宿主不会再下发这个字段，见 sessions.js 的用法）。 */
function pendingKind(sessionId) {
  const open = openEntries(sessionId);
  if (open.length === 0) return undefined;
  const approval = open.some((entry) => entry.questions.some((question) => {
    const intent = question && question.intent;
    return intent && typeof intent === 'object' && intent.kind === 'approval';
  }));
  const planReview = open.some((entry) => entry.questions.some((question) => {
    const intent = question && question.intent;
    return intent && typeof intent === 'object' && intent.kind === 'plan-review';
  }));
  return planReview ? 'plan-review' : approval ? 'approval' : 'question';
}

/** 测试用：清空全部进程内状态（真实运行时由插件卸载时的 disposer 收尾）。 */
function resetForTest() {
  watchers.clear();
  entries.clear();
  bySession.clear();
  settledAnswers.clear();
  pushNotifier = null;
}

function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return null;
  if (typeof session.id === 'string' && session.id) return session.id;
  const header = session.header;
  return header && typeof header.id === 'string' && header.id ? header.id : null;
}

function sessionIdOfRequest(request) {
  const agent = request && request.agent;
  const session = agent && agent.session;
  return sessionIdOf(session);
}

/** 把回答批次校验成宿主 `AskUserQuestionAnswer` 的形状：每题恰好一条、标题合法。 */
function normalizeAnswers(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) return null;
  const byId = new Map();
  for (const answer of answers) {
    if (!answer || typeof answer.id !== 'string' || byId.has(answer.id)) return null;
    if (!Array.isArray(answer.selected) || !answer.selected.every((label) => typeof label === 'string')) return null;
    if (answer.custom !== undefined && typeof answer.custom !== 'string') return null;
    byId.set(answer.id, {
      id: answer.id,
      selected: [...answer.selected],
      ...(answer.custom === undefined ? {} : { custom: answer.custom }),
    });
  }
  if (!questions.every((question) => byId.has(question.id))) return null;
  return questions.map((question) => byId.get(question.id));
}

/** 绑上钩子请求：从此这条挂起项「答得动」，并接上宿主的取消信号。 */
function bindRequest(entry, request) {
  entry.bound = true;
  // 留一个身份引用：手机答完之后要按它找回宿主转发给桌面窗口的那一发（见 cancelForwardedCards）。
  entry.requestRef = request;
  pushCard(entry);
  interactionSignal.bump(entry.sessionId);
  const signal = request.signal;
  if (!signal || typeof signal.addEventListener !== 'function') return;
  const onAbort = () => {
    entry.signalReason = signal.reason;
    // 宿主的等待上限到点会以 ASK_TIMED_OUT 撤销这一问。人在这场授权里什么都没点，
    // 卡却没了——这一点要单独告诉手机，不然它只能画成「被别处答掉」那张说明。
    entry.expired = Boolean(signal.reason) && typeof signal.reason === 'object'
      && signal.reason.code === 'ASK_TIMED_OUT';
    settle(entry, null);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const release = entry.release;
  entry.release = (result) => {
    signal.removeEventListener('abort', onAbort);
    release(result);
  };
}

/** 宿主「这一趟没有任何答案方」的失败码（`dsh-user-questions` 的 `noAnswerer`）。 */
function noAnswerer(error) {
  return Boolean(error) && typeof error === 'object' && error.code === 'NO_PROVIDER';
}

/**
 * 换代 / 卸载时取消挂起提问的原因。
 *
 * 形状照 `dsh-user-questions` 的 `UserQuestionError` 来：宿主的 `restoreUserQuestionError` 认
 * `name === 'UserQuestionError'` + 字符串 `code`，据此重建真错误并按 code 分派。用
 * `ASK_ABORTED`（宿主自己中止提问时用的同一个码）而不是一个它不认识的码——否则会被工具层
 * 当成「答案方故障」包成 PROVIDER_ERROR，模型读成「提问不算数、自己往下走」。
 *
 * message 写明是插件换代导致的取消，排在宿主的通用措辞前面，日志和工具结果里都能一眼分清
 * 是「换代收走了这条提问」而不是人点了跳过或 provider 真坏了。
 */
function bridgeReloadCancelled() {
  return Object.assign(
    new Error('插件更新换代/卸载，取消了这条仍在等待回答的提问'),
    { name: 'UserQuestionError', code: 'ASK_ABORTED' },
  );
}

/**
 * 挂起这条请求直到有人回答：桌面的转发与手机的卡**同时进行**，谁先答就用谁的答案。
 *
 * 桌面先答就结算挂起项；手机先答则把回答交回钩子，桌面卡由 `cancelForwardedCards` 主动收掉 ——
 * 宿主只为「限时提问」做了收尾，本桥跑的是阻塞式提问，没人替桌面撤回那一发。被撤时 `downstream`
 * 会再落一次，race 处理函数已挂着，`settle` 也幂等。
 *
 * `NO_PROVIDER`（桌面没开 / delegate 回来）**任何情况下都不是结论**，也跟手机有没有在看无关：
 * 只在有观众时才继续等，会让本来还能答的提问被判成没人答、模型当被跳过。收尾只有手机作答
 * （`entry.wait`）或宿主取消（见 `bindRequest` 的 onAbort）。
 */
function holdForPhone(entry, next) {
  const downstream = Promise.resolve().then(() => next()).then(
    (answer) => { settle(entry, null); return answer; },
    (error) => {
      if (noAnswerer(error)) return new Promise(() => {});
      settle(entry, null);
      throw error;
    },
  );
  const fromPhone = entry.wait.then((result) => {
    if (result.answers) return { answers: result.answers };
    // 手机这条路没给出答案（被取消）：按宿主的 abort 语义把原因抛回去，
    // 别假装成了一个空回答。
    const reason = entry.signalReason;
    throw reason instanceof Error ? reason : new Error('ask_user_question aborted');
  });
  return Promise.race([fromPhone, downstream]);
}

/**
 * 收掉桌面那张卡：把宿主已经发给桌面窗口、还挂着的那一发转发撤掉。
 *
 * 桌面那张卡不是本桥画的：宿主把提问转发给桌面窗口之后，窗口自己按那一发长出一张卡，
 * 只有三种情况会让它消失 —— 桌面自己答、这一轮被取消、宿主主动撤回那一发。「两边同时
 * 出卡」靠的就是转发，而宿主只在「限时提问」路径上做了落定后的撤回；这版宿主的
 * `ask_user_question` 跑的是阻塞式，手机先答之后没人去收，卡就一直悬着。
 *
 * 认哪一发、怎么撤都由传输层做（网关按请求对象本身登记这些挂起的转发）：这里只把「这一问
 * 的请求对象」交出去。认不到（老宿主没这道网关）就什么都不做 —— 「桌面没卡可收」本来就是对的。
 */
function cancelForwardedCards(ctx, entry) {
  if (!entry.requestRef) return;
  cancelForwardedRequests(ctx, entry.requestRef, new Error('手机已经回答了这条提问'));
}

function onQuestionRequest(request, next) {
  const sessionId = sessionIdOfRequest(request);
  if (!sessionId) return next();
  const entry = entryFor(sessionId, request);
  bindRequest(entry, request);
  // 旁路转发：桌面和手机同时出卡。少转这一下，手机看着的时候桌面从源头就没有卡 ——
  // 而桌面那张卡只由「被转发的请求」长出来，之后切过去也补不回来。
  return holdForPhone(entry, next);
}

/** 装上提问桥（只在 0.2.x 那一侧装，理由与审批桥相同）。 */
function installQuestionBridge(ctx, pushNotify) {
  if (pushNotify !== undefined) setPushNotifier(pushNotify);
  const dispose = ctx.on('user-questions/request', onQuestionRequest, { prepend: true, global: true });
  return () => {
    dispose();
    // 换代/卸载会跑这个清理。挂起提问按宿主的取消码收尾（见 bridgeReloadCancelled），
    // 别再走裸的 `ask_user_question aborted` —— 那会被宿主当成 provider 故障，模型于是
    // 把「提问被换代取消」读成「不算授权、自己往下走」。settle 会广播 question/resolved
    // 收掉手机那张卡，取消原因经 entry.signalReason 交给 holdForPhone 抛回钩子。
    for (const entry of [...entries.values()]) {
      if (!entry.signalReason) entry.signalReason = bridgeReloadCancelled();
      settle(entry, null);
    }
  };
}

/**
 * POST /api/mobile/v1/question/respond —— `{rpcId, sessionId, answer:{answers}}`。
 *
 * 先查本桥的挂起项；查不到就交回 `ctx.apiProxy.respond`（0.1.x 真 apiProxy 的归宿；0.2.x
 * 兼容桥会回 `host-unsupported`，落到下面那条 409）。
 *
 * respond 在两条通道上的返回形态不一样：0.1.x 是 `Promise<{accepted}>`，0.2.x 兼容桥是同步
 * 对象。同步对象上没有 `.catch`，直接链 Promise 会抛 TypeError 被路由守卫兜成 500，而不是
 * 409，手机只看到「提交失败」的原始异常。
 */
async function handleQuestionRespond(ctx, req, res) {
  const body = await readJsonBody(req);
  if (!body || typeof body.rpcId !== 'string' || !body.rpcId || typeof body.sessionId !== 'string' || !body.sessionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { rpcId, sessionId, answer }' } });
  }
  const entry = entries.get(body.rpcId);
  if (entry && !entry.settled && entry.bound && entry.sessionId === body.sessionId) {
    const answers = normalizeAnswers(entry.questions, body.answer && body.answer.answers);
    if (!answers) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'answer.answers 必须每题恰好一条、含合法 selected' } });
    }
    settle(entry, answers);
    cancelForwardedCards(ctx, entry);
    return sendJson(res, 200, { ok: true, accepted: true });
  }
  const replay = settledAnswers.get(body.rpcId);
  if (replay && replay.sessionId === body.sessionId) {
    const answers = normalizeAnswers(replay.questions, body.answer && body.answer.answers);
    if (answers && JSON.stringify(answers) === JSON.stringify(replay.answers)) {
      return sendJson(res, 200, { ok: true, accepted: true });
    }
  }
  const receipt = await respondViaLegacyProxy(ctx, {
    type: 'client-response',
    rpcId: body.rpcId,
    result: { ok: true, value: { sessionId: body.sessionId, answer: { answers: (body.answer && body.answer.answers) || [] } } },
  });
  if (!receipt || receipt.accepted !== true) {
    // 本桥不认识这个 rpcId，旧通道也不认：这条提问在**我们这一侧**已经死了
    // （挂起项只活在进程内，插件重载 / 宿主重启就没了）。
    //
    // 这里**故意不推 question/resolved 收卡**：手机端要靠这张卡把「为什么没答成」
    // 显示出来（`UserQuestionDock` 的 error 行），卡一收掉就跟着卸载，那句话没地方落。
    // 留着卡也没有副作用：这条 rpcId 在本桥表里根本不存在，再点一次同样回 409、刷新
    // 同一句说明。真正该收卡的是「别人已经答掉了」，那条路在 settle 里。
    return sendJson(res, 409, {
      ok: false,
      error: {
        code: 'not-pending',
        message: '这条提问已经不在等待回答（插件重载或宿主重启后挂起的提问会失效），请回桌面端作答。',
      },
    });
  }
  sendJson(res, 200, { ok: true, accepted: true });
}

/**
 * 把回答交回旧通道的 `ctx.apiProxy.respond`，Promise 与同步对象两种返回都收。
 *
 * 0.1.x 是 Promise，0.2.x 兼容桥是同步的 `{result:{ok:false,...}}`；同步对象上没有 `.catch`，
 * 不能链 Promise。抛错与「通道说没有」一律折算成 null，调用方据此如实回 409。
 */
async function respondViaLegacyProxy(ctx, message) {
  const proxy = ctx && ctx.apiProxy;
  if (!proxy || typeof proxy.respond !== 'function') return null;
  try {
    const reply = proxy.respond(message);
    // 同步对象与 Promise 都要：先 await（对普通对象是恒等），拿到的仍可能是信封。
    const settled = await reply;
    return settled && typeof settled === 'object' ? settled : null;
  } catch {
    return null;
  }
}

module.exports = {
  installQuestionBridge,
  handleQuestionRespond,
  attachSession,
  pendingKind,
  pendingCardOf,
  setPushNotifier,
  resetForTest,
};
