// 2026-12-29：会话与归档两份快照都须排除未读全或陈旧的响应，才可拿来确认删除。
// 桌面共享登记里的归档编号跨 Agent，监控沿用上一次读到的集合时按来源认归属，避免换代后同号会话被旧归档遮住。
// 2026-12-16：摘要自带 pendingInteraction 时优先透传宿主的 pendingCard（桌面连接器），不再一律不出卡。
'use strict';

/**
 * 会话行的两条共享判定：**哪些会话算这条设备的会话**、**它是不是在等人回话**。
 *
 * 抽出来的理由：`/sessions`（完整列表）与 `/monitor`（后台提醒的状态位视图）都要这两条，
 * 而两份各写一遍的坏处不是多写几行，是判据会分叉 —— 表现成「侧栏里根本没有这条会话，
 * 手机却为它响了一声」，或者「归档掉的会话还在后台提醒你」，从现象看不出是同一条判据
 * 分家。所以让两条路由问同一个函数。
 *
 * 依赖方向：本文件只依赖 envelope / approvals / questions，**不** require sessions.js
 * （否则 sessions.js 引它就成了环，见 module-split.test.cjs 的查环）。
 */

const { unwrap } = require('./envelope.js');
const approvals = require('./approvals.js');
const questions = require('./questions.js');
const { sessionListProjectionOf } = require('./session-cache.js');
const { sessionListSource } = require('./agent-identity.js');

function incompleteHostList(value) {
  return !value || value.hasMore === true || Boolean(value.nextCursor)
    || value.stale === true || value.derived === true || value.unchanged === true
    || value.partial === true || value.complete === false;
}

/**
 * 宿主的两个会话集合（同一次 `workspace.list` 快照里拿到）：
 *
 * - `archivedSessionIds`：已归档会话。`sessions.list` 自身不过滤归档，移动端必须自己读。
 * - `pinnedSessionIds`：置顶会话。摘要里没有置顶字段，不读就画不出置顶标记。
 *
 * 两个集合并成一次 RPC：同源同一次快照，会话列表每 10 秒重建一次。取不到时都回空并带
 * `known: false`：**列表**（`/sessions`）按空集合画，宁可多显示几行也不让一次抖动清空侧栏；
 * **提醒**（`/monitor`）不许把「不知道」当「没有归档」，另用一本账沿用最近一次读到的归档集合。
 */
async function workspaceSessionFlags(ctx) {
  try {
    const resp = await ctx.apiProxy.workspace.list({ rpcId: 'mobile', method: 'workspace.list', payload: {} });
    const value = unwrap(resp).value;
    // 集合被人当成 Set 传过（宿主与本仓库两个来源形状不一样，dsh-devmap 专门归一化过），
    // 所以数组与 Set 都收：只认 `Array.isArray` 会让那一类宿主上的归档过滤恒失效。
    const idSetOf = (field) => {
      const raw = value && value[field];
      const list = Array.isArray(raw) ? raw : (raw instanceof Set ? [...raw] : null);
      return list ? new Set(list.filter(id => typeof id === 'string')) : null;
    };
    const archived = incompleteHostList(value) ? null : idSetOf('archivedSessionIds');
    // 判据只看归档那一格：置顶是画图用的，缺了顶多个图钉，不值得让它把归档判断一起拖死。
    const pinned = idSetOf('pinnedSessionIds') ?? new Set();
    if (!archived) return { archived: new Set(), pinned, known: false };
    return { archived, pinned, known: true };
  } catch {
    return { archived: new Set(), pinned: new Set(), known: false };
  }
}

/**
 * `/monitor` 用的归档集合：**只认读到的**，读不到就沿用上一次读到的那一份。
 *
 * 不跟列表一样 fail-open：这条视图决定「要不要在后台叫醒人」，一次读不到按空集合画，已归档
 * 会话会重新进清单 —— 原生刚因它消失而清了基线，成了「第一次见到」，那一轮若结束在十分钟内
 * 就再响一遍。也刻意**不**回 5xx：README 那条是「一拍什么都没取到就退回完整清单」，而这条
 * RPC 在 0.2.0 宿主上要现开 `workspace.follow` 取首帧（8 秒预算），失败率不低，哑掉比偶尔
 * 多滤错更贵。一本账都没有时退回空集合：原生那时也没有基线，首拍只建基线不提醒。
 */
const archivedSessionIds = { ids: null, source: '' };

async function archivedSessionIdsForMonitor(ctx) {
  const source = sessionListSource(ctx);
  const { archived, known } = await workspaceSessionFlags(ctx);
  // 桌面共享登记跨 Agent：只有当前来源在清单投影里核验过的归档归属才算数，
  // 换代后沿用旧 Agent 的归档集合会把新 Agent 的同号会话从后台提醒里遮掉。
  const projection = sessionListProjectionOf(ctx);
  const scoped = source?.startsWith('desktop:') && projection.aux?.sessionSource === source
    ? projection.aux.archived : null;
  if (source !== archivedSessionIds.source) {
    archivedSessionIds.ids = null;
    archivedSessionIds.source = source;
  }
  if (known) {
    archivedSessionIds.ids = scoped instanceof Set ? scoped : archived;
    return archivedSessionIds.ids;
  }
  return archivedSessionIds.ids ?? archived;
}

/** 仅供守卫重置进程内那本归档账。 */
function resetArchivedSessionIdsForTest() {
  archivedSessionIds.ids = null;
  archivedSessionIds.source = '';
}

/**
 * 「这条会话是不是在等人回话」以及等的是什么。
 *
 * 宿主摘要里带就用它的（0.1.x / 桌面口径）；0.2.x 的宿主摘要**不带**这个字段（桌面上
 * 那个标记是桌面客户端自己算的），这时用两道桥的账 —— 少了这一条，手机在列表页连黄点
 * 都不会亮，后台也不会为「等你审批」响一声。审批优先：一次 turn 里审批总是挡在提问前面。
 */
function pendingInteractionOf(sessionId, summary) {
  const reported = summary && summary.pendingInteraction;
  if (reported === 'approval' || reported === 'plan-review' || reported === 'question') return reported;
  if (approvals.hasPending(sessionId)) return 'approval';
  return questions.pendingKind(sessionId);
}

/**
 * 这条会话挂着的卡**本身**（推送帧原样），拿不到就 undefined。
 *
 * 给 `/monitor` 用：手机上那张「等你回答 / 等你审批」的卡只有一条来路 —— 实时流重新
 * 接上时插件的补发。回前台那条重连一旦落空（退避中、宿主把流收了、网络还没被采纳），
 * 卡就缺到用户切一次会话为止。后台轮询顺手把卡的内容一起带回去，回前台问原生就能取到，
 * 不必等网络。审批优先，与 `pendingInteractionOf` 同序 —— 两处判据分家会让「黄点写着
 * 审批、卡片却是提问」。
 *
 * 摘要自己带了 `pendingInteraction`（0.1.x / 桌面口径）时，卡由宿主一起给：桌面连接器
 * 在 `pendingCard` 里放的就是实时流那一帧（一字不差），原样转给手机即可。宿主没给卡就只有
 * 标记 —— 那时本桥手上也没有帧，宁可不出字段（「不知道」），不自己拼一张。
 */
function pendingCardOf(sessionId, summary) {
  const reported = summary && summary.pendingInteraction;
  if (reported === 'approval' || reported === 'plan-review' || reported === 'question') {
    const card = summary.pendingCard;
    if (card && typeof card === 'object' && typeof card.type === 'string' && typeof card.rpcId === 'string') return card;
    return undefined;
  }
  return approvals.pendingCardOf(sessionId) || questions.pendingCardOf(sessionId);
}

module.exports = {
  incompleteHostList,
  workspaceSessionFlags,
  archivedSessionIdsForMonitor,
  resetArchivedSessionIdsForTest,
  pendingInteractionOf,
  pendingCardOf,
};
