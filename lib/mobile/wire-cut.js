'use strict';

/**
 * 移动线路的减法：宿主事件里哪些字段不下发给手机。
 *
 * App 对话页不看「过程」，推理、工具参数、工具结果正文与 write/edit 的 diff 都不上线路。工具参数
 * 两头收：落定的 tool-call 块只剩骨架，流式 `tool-call-delta` 的 `argumentsDelta`（write/edit 就是
 * 整份文件）只留帧、不留内容。留下工具结果里的图片，与三张轮尾卡的料（`exit_plan_mode` 的 `plan`、
 * `extension_present` 的 `extension`、`schedule_create` 的 JSON）。
 *
 * 还要收「帧数」：参数砍空后的工具增量帧（一次调用几十帧、每窗补 2KB）与没人消费的 `tool/call`
 * 事件整条丢掉 —— 一个工具调用在线上只剩**一帧身份**（`id` + `name`）加一帧结果。直播帧循环与历史
 * 派生调同一份实现，写两份迟早漂。`todo_write` 例外：留一小截，用的是 `todo-phases.js` 的瘦身投影。
 *
 * 落定的 `assistant/message` 还带两格整份的**回放底料**：`data.stream`（这一步的推理全文、逐字
 * 时序与每块 `texts`）与 `message.source.replayState`（模型原始回执）。手机从来不读它们（正文只
 * 从 `message.content` 取），而真机一条长任务十七兆里近九兆是前者 —— 一并摘掉。
 */

const { slimTodoArguments, todoPhaseOf } = require('./todo-phases.js');

/**
 * 三张轮尾卡要用的工具：只有它们的 `arguments` 原文留着。
 *
 * 与 `history-derive.js` 的 `ENTRY_OUTCOME_TOOLS`（薄入口给哪些出卡调用留一行）不是同一张
 * 表：那张管「一轮只留几条调用」，这张管「参数发不发」，只是成员恰好一样。新增轮尾卡时
 * 两边都要看一眼。
 */
const ARGUMENT_KEEP_TOOLS = new Set(['exit_plan_mode', 'extension_present', 'schedule_create']);

/**
 * 与上一条相反的另一档：`todo_write` 的参数**不保留、只瘦身**。
 *
 * 它不在 `ARGUMENT_KEEP_TOOLS` 里，也别加进去 —— 那份是「轮尾卡要解析的原文，一个字不能少」，
 * 而待办清单可能是几十条中文，整份下发只是把一份长列表搬上线路。手机要的是「现在第几步、
 * 那一步叫什么」，所以这里换成 `todo-phases.js` 的最小投影（`[{c,s}]`，单条截断、整份限量），
 * 投影里顺带算出 `phase`，手机不解析也能直接画。规则本身在 `todo-phases.js`，这份文件只管
 * 「哪一块走它」，与旁边两条减法同一个位置。
 */
const TODO_SLIM_TOOLS = new Set(['todo_write']);

/**
 * 结果正文唯一保留的一项：定时任务卡解析它上面的 JSON，解不出来就不出卡（见 App 的
 * `turn-tail-cards`），所以这份正文一个字都不能少、也不能截断。
 */
const OUTPUT_KEEP_TOOLS = new Set(['schedule_create']);

/** 这一块内容是不是图片（附件引用、内联字节、还原失败三种形状都算）。 */
function isImagePart(part) {
  return Boolean(part) && typeof part === 'object' && part.type === 'image';
}

/** 工具结果的内容块：只留图片块，正文（text 与其它一切）整条不要。 */
function cutToolResultParts(parts) {
  if (!Array.isArray(parts)) return parts;
  const kept = parts.filter(isImagePart);
  return kept.length === parts.length ? parts : kept;
}

/**
 * 工具结果的内容：两种形状都认（当前是块数组、老日志是 `{ isError, content }` 信封），
 * 信封壳必须原样留着 —— 结果级失败态挂在它上面（与 `history-derive.js` 的 `toolResultParts`
 * 同一口径），剥掉壳子失败的工具就会显示成成功。
 */
function cutToolResultContent(content) {
  if (!Array.isArray(content)) return content;
  const first = content[0];
  const envelope = content.length === 1 && first && typeof first === 'object' && typeof first.type !== 'string' ? first : null;
  if (!envelope) return cutToolResultParts(content);
  const inner = Array.isArray(envelope.content) ? envelope.content : [];
  const kept = cutToolResultParts(inner);
  return kept === inner ? content : [{ ...envelope, content: kept }];
}

/**
 * 一条 `tool/result` 事件：只留 callId、状态与图片（`state` 由 `message.isError` 与
 * `data.error.code` 派生，两者都要留着），正文只给 `OUTPUT_KEEP_TOOLS` 里的工具留着，
 * `data.meta`（write/edit 的已应用 diff）整条丢掉。
 */
function cutToolResultEvent(event, toolName) {
  const data = event && event.data;
  if (!data || typeof data !== 'object') return event;
  const message = data.message;
  if (!message || typeof message !== 'object') return event;
  const content = OUTPUT_KEEP_TOOLS.has(toolName) ? message.content : cutToolResultContent(message.content);
  if (content === message.content && data.meta === undefined) return event;
  const { meta: _droppedDiffs, ...rest } = data;
  return { ...event, data: { ...rest, message: content === message.content ? message : { ...message, content } } };
}

/**
 * 一块 assistant 内容：推理整块不要，tool-call 收成骨架 `{ type, id, name }`。
 *
 * `todo_write` 是唯一一块「参数换个瘦版本发」的：骨架形状不变（`type` / `id` / `name` 都在，
 * App 就是按 `name === 'todo_write'` 找它），`arguments` 换成 `todo-phases.js` 的投影，
 * 能算出当前阶段时再挂一格 `phase`（`{ index, total, label }`，与 `todoPhaseOf` 同一份）。
 * 投影不出来就还是骨架、`arguments` 不出现 —— 与今天的行为一致，手机那边按「没有清单」处理。
 */
function cutAssistantBlock(block) {
  if (!block || typeof block !== 'object') return block;
  if (block.type === 'reasoning') return null;
  if (block.type !== 'tool-call') return block;
  if (ARGUMENT_KEEP_TOOLS.has(block.name)) return block;
  const skeleton = { type: 'tool-call' };
  if (block.id !== undefined) skeleton.id = block.id;
  if (block.name !== undefined) skeleton.name = block.name;
  if (TODO_SLIM_TOOLS.has(block.name)) {
    const slim = slimTodoArguments(block.arguments);
    if (slim !== undefined) skeleton.arguments = slim;
    const phase = todoPhaseOf(block.arguments);
    if (phase !== null) skeleton.phase = phase;
  }
  return skeleton;
}

/** assistant/message 的内容块：逐块过上面那一条规则（没改动的帧原样返回，省一次复制）。 */
function cutAssistantContent(content) {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const out = [];
  for (const block of content) {
    const kept = cutAssistantBlock(block);
    if (kept !== block) changed = true;
    if (kept !== null) out.push(kept);
  }
  return changed ? out : content;
}

/** 一条 `assistant/message` 事件：content 过上面那一条规则。 */
function cutAssistantEvent(event) {
  const data = event && event.data;
  const message = data && data.message;
  if (!data || typeof data !== 'object' || !message || typeof message !== 'object') return event;
  // 回放底料整份摘掉：`stream` 是这一步的流式过程（推理全文与逐字时序），`source` 是模型原始
  // 回执。手机两条都不消费；推理正文本身仍由下面 `cutAssistantContent` 那条块规则管。
  const { stream: _stream, ...restData } = data;
  const { source: _source, ...restMessage } = message;
  const content = Array.isArray(restMessage.content)
    ? cutAssistantContent(restMessage.content)
    : restMessage.content;
  return {
    ...event,
    data: { ...restData, message: content === restMessage.content ? restMessage : { ...restMessage, content } },
  };
}

/**
 * 一条 `tool/call` 事件：**整条不下发**。
 *
 * 手机端对这条事件没有任何消费者：调用名由工具块的身份帧带到，状态与图片由 `tool/result`
 * 回填，三张轮尾卡的料取自 `assistant/message` 里的 tool-call 块（见 App 的 `turn-tail-cards`）。
 * 而它带 seq，属于「其余帧补满整份」那一类 —— 一帧就是 2KB 注释，一个长任务几十次调用、
 * 两次报路（宿主→中转→手机）都是白走的。
 */
function cutToolCallEvent() {
  return null;
}

/**
 * 一块流式增量：`tool-call-delta` 只留**身份帧**，其余整帧丢掉。
 *
 * 参数正文不下发（`write` / `edit` 的参数就是整份文件内容，按 token 一帧地推），于是同一块
 * 后面那些帧只剩 `{ type, index }` —— 而 `index` 对手机没有用处，它要的是「有个工具开始了」
 * 和那个工具叫什么。这些空壳在线上按 200ms 一窗合并、每窗补到 2KB（见 `stream.js`），
 * 一个改文件的调用光参数流式那十几秒就能白走几十上百 KB。
 *
 * 判据只看这一帧自己带不带身份（`id` / `name`），不记状态：宿主把名字放在第一帧，也有的
 * 宿主分开给，两种都留得住。
 */
function cutAssistantChunkEvent(event) {
  const data = event && event.data;
  const chunk = data && data.chunk;
  if (!chunk || typeof chunk !== 'object' || chunk.type !== 'tool-call-delta') return event;
  const identifies = chunk.id !== undefined || typeof chunk.name === 'string';
  if (!identifies) return null;
  if (chunk.argumentsDelta === undefined) return event;
  const { argumentsDelta: _droppedArguments, ...rest } = chunk;
  return { ...event, data: { ...data, chunk: rest } };
}

/**
 * 事件类型 → 这条事件该怎么减：能减的类型走对应的一条规则，其余原样透传。
 * **返回 null = 这条事件整条不上线路**，调用方必须跳过它（见 `stream.js` 的两处）。
 */
/**
 * 手机端没有任何消费者的事件类型：整条不上线路。
 *
 * 只收「真的占量、且 APP 侧零引用」的几类，零碎的小事件不值得为它多一条规则。
 * 桌面任务面板的数据走 `session/jobs` 帧；进程内任务登记 / 结算、收件箱拼接与并行工具派发
 * 都是宿主内部的事，手机拿到也只能丢。
 */
const DROPPED_EVENT_TYPES = new Set([
  'job/registered',
  'job/settled',
  'agent/inbox/spliced',
  'tool/ptc-dispatch',
  'tool/ptc-dispatch-start',
]);

function cutEvent(event, names) {
  if (!event || typeof event !== 'object') return event;
  if (event.type === 'assistant/message') return cutAssistantEvent(event);
  if (event.type === 'assistant/chunk') return cutAssistantChunkEvent(event);
  if (event.type === 'tool/result') {
    const source = event.data && event.data.message && event.data.message.source;
    return cutToolResultEvent(event, names && source ? names.nameOf(source.callId) : undefined);
  }
  if (event.type === 'tool/call') return cutToolCallEvent(event);
  if (DROPPED_EVENT_TYPES.has(event.type)) return null;
  // 请求头只派生模型身份到 session/turn-facts，不把整份请求配置放进常规流。
  if (event.type === 'request/header') return null;
  return event;
}

/**
 * callId → 工具名。
 *
 * `tool/result` 自己不带动工具名（只有 `source.callId`），而「这条结果的正文要不要留」
 * 取决于工具名，所以要在事件流里把配对攒起来。三个来源：`tool/call` 事件、assistant 消息
 * 里的 tool-call 块、流式 tool-call 增量。攒不到名字就按「不留正文」处理 —— 宁可少一张
 * 定时任务卡（权威历史那条路会补上），也不能把别的工具输出当成卡的料发出去。
 */
function createToolNameIndex() {
  const byCallId = new Map();
  const remember = (rawId, rawName) => {
    if (rawId === undefined || rawId === null) return;
    const callId = typeof rawId === 'string' ? rawId : String(rawId);
    if (!callId || typeof rawName !== 'string' || rawName === '') return;
    byCallId.set(callId, rawName);
  };
  const absorb = (event) => {
    const data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (event.type === 'tool/call') {
      remember(data.callId, data.name);
      return;
    }
    if (event.type === 'assistant/chunk') {
      const chunk = data.chunk;
      if (chunk && typeof chunk === 'object') remember(chunk.id, chunk.name);
      return;
    }
    if (event.type !== 'assistant/message') return;
    const content = data.message && Array.isArray(data.message.content) ? data.message.content : null;
    if (!content) return;
    for (const block of content) {
      if (block && block.type === 'tool-call') remember(block.id, block.name);
    }
  };
  return {
    absorb,
    /** 一次把一批事件（回放取回的历史窗口）吸进来。 */
    absorbAll: (events) => { for (const entry of events || []) absorb(entry && entry.event ? entry.event : entry); },
    nameOf: (callId) => (callId === undefined || callId === null ? undefined : byCallId.get(typeof callId === 'string' ? callId : String(callId))),
  };
}

module.exports = {
  ARGUMENT_KEEP_TOOLS,
  OUTPUT_KEEP_TOOLS,
  cutEvent,
  cutAssistantBlock,
  cutAssistantContent,
  cutAssistantEvent,
  cutToolCallEvent,
  cutToolResultContent,
  cutToolResultEvent,
  createToolNameIndex,
};
