// 2026-12-11：宿主动作表从空表改成可登记——第三方插件在 package.json 声明名字、在 apply(ctx) 里经 dshMobileHostActions 登记处理函数。
'use strict';

/**
 * 扩展卡的宿主侧：卡状态账本、扩展动作登记表，以及给模型用的 `extension_present` 工具。
 *
 * 卡状态要落在宿主家里：扩展页回写标题与说明之后，手机重进会话、刷新列表都会从历史重新
 * 拼卡，没有这份账本，卡就停在声明那一刻的样子。账本与会话日志无关，清理会话不连带它。
 *
 * 动作名是一张预先枚举的白名单：扩展能让宿主做的事必须由插件先声明、再由宿主登记处理函数，
 * 不能在消息里现拼一个动作名。这条边界与移动 API 的能力面相同——不暴露 shell、系统设置、
 * 任意文件读写。没登记的动作名一律拒。
 */

const fs = require('node:fs');
const path = require('node:path');

const { sendJson, readJsonBody } = require('../shared/http-util');
const { dshHome } = require('../shared/paths');
// 声明的解析与 profile 扫描都在第三方发现那一侧，这里只负责「登记 + 执行」，不另立一套口径。
const { ACTION_NAME_RE, discoverHostActions, isReservedHostAction } = require('./third-party-extensions.js');

/** 账本文件名。跟会话日志分开，清理会话时不动它。 */
const CARDS_FILE = 'mobile-extension-cards.json';
/** 一条卡状态的标题 / 说明上限：App 那张卡只画一行，长正文只会把它撑坏。 */
const MAX_TEXT = 200;
/** 整张表的上限：会话越积越多，不封顶的话这份 JSON 会一直长下去。 */
const MAX_CARDS = 500;

function cardsFile() {
  return path.join(dshHome(), CARDS_FILE);
}

/**
 * 读整张表。文件不在、读坏、形状不对都当空表 —— 账本是锦上添花，读不出来不该让请求失败
 * （卡按声明的样子画，下一次回写会把它补回来）。
 */
function readLedger() {
  let text;
  try { text = fs.readFileSync(cardsFile(), 'utf8'); } catch { return {}; }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return {}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return parsed;
}

/**
 * 整份覆写。**写失败不抛**：回写卡状态是扩展页的一次旁路动作，写不进去最多是下次进会话
 * 看到旧状态，不该把这次请求变成失败。仍然是先写临时文件再改名，宿主随时可能被杀。
 */
function writeLedger(table) {
  const file = cardsFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(table, null, 2)}\n`);
    fs.renameSync(temp, file);
  } catch { /* 旁路：写不进去就算了 */ }
}

function cardKey(sessionId, cardId) {
  return `${sessionId}:${cardId}`;
}

function textOf(value) {
  return typeof value === 'string' ? value.slice(0, MAX_TEXT) : '';
}

/** 一条记录至少要有身份：会话、卡、扩展三者缺一就没有可认的卡。 */
function validCard(input) {
  if (!input || typeof input !== 'object') return null;
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const cardId = typeof input.cardId === 'string' ? input.cardId.trim() : '';
  const extension = typeof input.extension === 'string' ? input.extension.trim() : '';
  const title = textOf(input.title);
  const detail = textOf(input.detail);
  // title 与 detail 都空等于「这张卡什么都没变」，收下来只会把声明时那句话擦掉。
  if (!sessionId || !cardId || !extension) return null;
  if (!title && !detail) return null;
  return { sessionId, cardId, extension, title, detail };
}

/** 丢掉最旧的那几条，直到表回到上限以内。 */
function trimLedger(table) {
  const entries = Object.entries(table);
  if (entries.length <= MAX_CARDS) return;
  entries.sort((left, right) => (Number(left[1].updatedAt) || 0) - (Number(right[1].updatedAt) || 0));
  for (const [key] of entries.slice(0, entries.length - MAX_CARDS)) delete table[key];
}

/**
 * 写一条卡状态。参数不合法回 null（调用方据此回 400），合法则回完整记录。
 *
 * 同一张卡重复回写是覆盖，不追加：`sessionId:cardId` 就是这张卡的身份，与 App 侧
 * 卡上的 id（那次工具调用的 id）是同一个东西。
 */
function writeCard(input) {
  const card = validCard(input);
  if (!card) return null;
  const table = readLedger();
  const record = { ...card, updatedAt: Date.now() };
  table[cardKey(card.sessionId, card.cardId)] = record;
  trimLedger(table);
  writeLedger(table);
  return record;
}

/** 这条会话里被回写过的卡状态。坏行丢掉，别的会话的一律不带上。 */
function readCards(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return [];
  const table = readLedger();
  const cards = [];
  for (const value of Object.values(table)) {
    if (!value || typeof value !== 'object') continue;
    if (value.sessionId !== sessionId) continue;
    if (typeof value.cardId !== 'string' || !value.cardId) continue;
    if (typeof value.extension !== 'string' || !value.extension) continue;
    cards.push({
      cardId: value.cardId,
      extension: value.extension,
      title: typeof value.title === 'string' ? value.title : '',
      detail: typeof value.detail === 'string' ? value.detail : '',
      updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
    });
  }
  return cards;
}

/**
 * 已登记的宿主动作：扩展 slug → { 动作名: 处理函数 }。
 *
 * 这张表一开始是空的，只有走 `registerHostAction` 才能往里加一项。登记同时过三道：扩展 slug
 * 与动作名都合规、动作名不在宿主保留名里、这一对在 profile 扫描出的声明白名单里（第三方插件
 * 自己的 package.json 写了 `dshMobileHostActions`）。处理函数由插件在 `apply(ctx)` 里交进来，
 * 不从 JSON 里 eval —— 声明只是名字，代码始终是插件自己的。只认表里的字面名字，不接受通配，
 * 也不接受调用方现拼的动作名。处理函数拿到的是扩展带来的 params，返回值放进 `result` 原样交回。
 */
/**
 * 跨代共享的那一点状态：注册表、当前这一代的 ctx、以及「服务已经 provide 过」这个事实。
 *
 * 为什么要跨代：宿主换代时新的 fiber 会在旧 fiber 还没收掉的时候就再 provide 一次同名服务，
 * cordis 直接抛 `service "dshMobileHostActions" has been registered at <dsh-mobile-plugin>`，
 * 整代装载失败——表现就是插件更新（含手机侧 OTA）必须重启 DSH 才生效。所以服务只在进程里
 * 挂一次，换代只换它内部读的那个 ctx；注册表也必须是同一张，否则旧服务写进旧代的表、
 * 新代读新代的空表，扩展动作会静悄悄全丢。
 *
 * 挂在 globalThis 上而不是模块级：换代会把模块重新 require 一遍，模块级变量每次都是新的。
 */
const SHARED = globalThis.__dshMobileHostActionsShared || (globalThis.__dshMobileHostActionsShared = {
  ctx: null,
  provided: false,
  table: null,
});
/** 注册表按进程只有一张：换代后旧服务写的和新代读的必须是同一张表。 */
const HOST_ACTIONS = SHARED.table || (SHARED.table = Object.create(null));

/** profile 的 `node_modules`：与扩展取数那侧同一个来源，取不到就没有声明白名单。 */
function pluginsRootOf(ctx) {
  try {
    const runtime = typeof ctx?.get === 'function' ? ctx.get('dshMobilePluginRuntime') : null;
    const status = runtime && typeof runtime.status === 'function' ? runtime.status() : null;
    return typeof status?.profileNodeModules === 'string' ? status.profileNodeModules : null;
  } catch {
    return null;
  }
}

/**
 * 登记一个宿主动作。返回是否收下 —— 插件侧拿它当判据，不靠异常。
 *
 * 只登记函数，不扩任何能力面：处理函数只收到 params，宿主没有把 shell / 系统设置 / 任意文件
 * 写的能力塞进去。重复登记同一对是覆盖，便于插件换代时重挂。
 */
function registerHostAction(ctx, extension, action, handler) {
  if (typeof extension !== 'string' || !ACTION_NAME_RE.test(extension)) return false;
  if (typeof action !== 'string' || !ACTION_NAME_RE.test(action)) return false;
  if (isReservedHostAction(action)) return false;
  if (typeof handler !== 'function') return false;
  const declared = discoverHostActions(pluginsRootOf(ctx))
    .some((entry) => entry.extension === extension && entry.action === action);
  if (!declared) return false;
  if (!HOST_ACTIONS[extension]) HOST_ACTIONS[extension] = Object.create(null);
  HOST_ACTIONS[extension][action] = handler;
  return true;
}

/** 卸掉一个动作：插件 dispose 时调用，避免卸载后旧处理函数还留在表里。 */
function unregisterHostAction(extension, action) {
  const table = typeof extension === 'string' ? HOST_ACTIONS[extension] : null;
  if (!table || typeof action !== 'string') return false;
  const removed = Object.prototype.hasOwnProperty.call(table, action);
  delete table[action];
  if (Object.keys(table).length === 0) delete HOST_ACTIONS[extension];
  return removed;
}

/** 测试与换代清表用：把登记表恢复到刚装载的样子。 */
function resetHostActions() {
  for (const key of Object.keys(HOST_ACTIONS)) delete HOST_ACTIONS[key];
}

/**
 * 给第三方插件的注册入口：cordis 服务 `dshMobileHostActions`。
 *
 * 插件在自己的 apply 里 `inject: ['dshMobileHostActions']`，然后用
 * `ctx.dshMobileHostActions.register(扩展 slug, 动作名, 处理函数)` 登记。服务对象冻结，
 * 插件改不了宿主那张表本身，只能通过下面三个方法。
 */
function hostActionBridge(ctx = null) {
  // 显式传 ctx 的（测试、单次装配）用它；服务对象本身不传，每次调用都读当下一代的那个。
  const current = () => ctx || SHARED.ctx;
  return Object.freeze({
    register: (extension, action, handler) => registerHostAction(current(), extension, action, handler),
    unregister: unregisterHostAction,
    actions: (extension) => [...actionsFor(extension)],
  });
}

/**
 * 装配注册服务。没有 reflect 的上下文（精简宿主 / 测试）静默跳过。
 *
 * 进程里只 provide 一次：换代时把服务内部读的 ctx 换成新的一代就够了。真到了旧服务已经被
 * 宿主管家收掉又没标记过（换过进程内实例之类）的地步，落到下面的 catch 里也只当挂上了，
 * 不再让整代装载失败——「更新要重启才生效」比「扩展动作暂时登记不上」更坏。
 */
function installHostActionBridge(ctx) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.provide !== 'function') return;
  SHARED.ctx = ctx;
  if (SHARED.provided) return;
  try {
    ctx.reflect.provide('dshMobileHostActions', hostActionBridge());
    SHARED.provided = true;
  } catch (error) {
    if (!/has been registered/.test(String(error))) throw error;
    SHARED.provided = true;
    try { ctx.logger?.warn?.(`dsh-mobile-plugin: dshMobileHostActions 已由上一代挂上，沿用不重挂（${String(error).slice(0, 120)}）`) } catch { /* 日志不反噬 */ }
  }
}

/** 这个扩展被宿主预先枚举过的动作名；没登记过就是空数组。 */
function actionsFor(extensionSlug) {
  if (typeof extensionSlug !== 'string' || !extensionSlug) return [];
  const table = HOST_ACTIONS[extensionSlug];
  return table ? Object.keys(table) : [];
}

/**
 * 让宿主替扩展办一件事。
 *
 * 动作名不在 `actionsFor` 里一律拒 —— 包括 `*` 这类看起来像通配的写法。有登记时按登记表
 * 里的处理函数执行；没登记时只剩这条拒绝分支，处理函数都不碰。
 *
 * **不抛异常**：被拒是预期结果，不是故障，调用方要拿它回 403 而不是 500。
 */
async function runAction(input) {
  const extension = input && typeof input.extension === 'string' ? input.extension : '';
  const action = input && typeof input.action === 'string' ? input.action : '';
  if (!extension || !action || !actionsFor(extension).includes(action)) {
    return { ok: false, code: 'extension-action-unknown', message: '该扩展没有登记这个动作' };
  }
  const handler = HOST_ACTIONS[extension][action];
  return { ok: true, result: await handler(input.params) };
}

/**
 * 模型声明一张扩展卡的工具。
 *
 * 卡本身不是这里存的：工具只把「哪个扩展、哪张卡、写了什么」说清楚，App 从历史里那次调用
 * 的参数画出卡，之后的状态回写落在上面那张账本里。所以这里不写账本 —— 声明与回写是两件事
 * （卡可以声明之后再也没人动过）。
 */
function registerExtensionTool(ctx) {
  const { defineTool } = require('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({
    name: 'extension_present',
    description: 'Declare a card that an installed extension takes over (for example a draft or a form flow). The card is drawn from this call; the extension page can later write back its title and detail.',
    parameters: {
      extension: { type: 'string', required: true, description: 'Slug of the installed extension that takes over this content.' },
      title: { type: 'string', required: true, description: 'One-line title shown on the card.' },
      detail: { type: 'string', description: 'Optional secondary line; keep it short, the card shows one line.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        extension: { type: 'string' }, title: { type: 'string' }, detail: { type: 'string' },
      } },
      render: (_args, value) => [{ type: 'text', text: `已为扩展 ${value.extension} 声明卡片：${value.title}` }],
    },
    execute: (args) => ({
      extension: args.extension,
      title: args.title,
      detail: typeof args.detail === 'string' ? args.detail : '',
    }),
  }));
}

/**
 * 装配层的入口：挂 `extension_present` 工具。
 *
 * 账本与三条路由不依赖这个工具，所以没有 tools 注入的 profile 照样能回写卡状态；缺注入
 * 时只静默跳过（cordis 抛的是 "cannot get property … without inject"，与 session-cleanup
 * 同一口径）。其余错误照抛 —— 不能把真的注册失败也当成「这个 profile 没注入」。
 */
function installExtensions(ctx) {
  try {
    registerExtensionTool(ctx);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    if (!message.includes('without inject')) throw error;
  }
}

/**
 * GET /api/mobile/v1/extension/cards?sessionId=…（token）
 *
 * 这条会话里被回写过的卡状态；没有会话 id 就回 400，不拿空数组冒充「没有卡」。
 */
async function handleExtensionCards(_ctx, req, res) {
  const url = new URL(req.url || '/', 'http://x');
  const sessionId = (url.searchParams.get('sessionId') || '').trim();
  if (!sessionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 sessionId' } });
  }
  sendJson(res, 200, { ok: true, cards: readCards(sessionId) });
}

/**
 * POST /api/mobile/v1/extension/card-state（token）
 * body: { sessionId, cardId, extension, title?, detail? }
 *
 * `sessionId` / `cardId` / `extension` 由 App 按卡本身填，不由扩展页提供 —— 页面能指定
 * 别人的卡就等于能回写别人的卡。写失败不回错误，理由在 writeLedger 上。
 */
async function handleExtensionCardState(_ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  const card = body ? writeCard(body) : null;
  if (!card) {
    return sendJson(res, 400, {
      ok: false,
      error: { code: 'bad-request', message: '需要 { sessionId, cardId, extension }，且 title 与 detail 不能都为空' },
    });
  }
  sendJson(res, 200, { ok: true, card });
}

/**
 * POST /api/mobile/v1/extension/action（token）
 * body: { extension, action, params? }
 *
 * 没登记的动作回 **403**：这不是请求坏了，是预期内的拒绝，App 侧据此让扩展页自己解释
 * 「这个动作宿主没开放」，而不是当成请求失败。`code` / `message` 放在顶层，与 App 那边
 * 读 `body.code` 的口径一致（见 `app/src/api/domains/extensions.ts`）。
 */
async function handleExtensionAction(_ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  if (!body || typeof body.extension !== 'string' || !body.extension
    || typeof body.action !== 'string' || !body.action) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { extension, action }' } });
  }
  const outcome = await runAction({ extension: body.extension, action: body.action, params: body.params });
  if (!outcome.ok) return sendJson(res, 403, { ok: false, code: outcome.code, message: outcome.message });
  sendJson(res, 200, { ok: true, result: outcome.result });
}

module.exports = {
  actionsFor,
  runAction,
  registerHostAction,
  unregisterHostAction,
  resetHostActions,
  hostActionBridge,
  installHostActionBridge,
  readCards,
  writeCard,
  registerExtensionTool,
  installExtensions,
  handleExtensionCards,
  handleExtensionCardState,
  handleExtensionAction,
  MAX_TEXT,
  MAX_CARDS,
};
