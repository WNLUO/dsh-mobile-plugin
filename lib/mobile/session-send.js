// 注册命令的处理方式和执行状态随原投递回执保存，命令正文仍留在目标会话。
// 附件单图 / 批量宽高重取按附件域单列在 session-attachment.js，这里只转出路由入口。
// 发送与回查询同一目标键，含分隔符的会话号和投递号也各自独立。
// 2026-12-29：派单只向明确支持定向停止的宿主交出原轮和投递号。
// 2026-12-16：带 modelSelection 的发送成功后立刻作废该会话模型目录缓存，手机紧跟新选中项。
// 2026-12-15：已读只推进本设备水位；桌面回执照旧留一笔，别的手机不跟着清。
// 2026-12-11：/commands 会话号可选 —— 不带时回 device-commands 记下的设备级副本。
// 2026-12-23：宿主没挂命令注册表时，点 Codex 技能菜单插入的 `/<name>` 改写成 `$<name>` 再发。
/** 发送前核对显式同意的模型接收方；旧宿主无切换能力时明确报错，不再静默沿用会话原模型。 */
'use strict';

/**
 * 发消息、slash 命令、会话的读/停/改名/分叉。
 *
 * promptOnce 的去重是唯一非平凡的逻辑：重试与连点会产生同一个 clientMessageId 的多次请求，
 * 同一会话内共享一个 prompt；成功记录不按时间窗过期，因为超时那一发很可能已交给宿主。**只缓存
 * 成功**，失败必须能重试。正好一个文本块且以 / 开头时派发为 slash 命令，未知命令回退普通消息；
 * slash 命令也按 clientMessageId 去重（换通道重投不能跑第二遍：压缩两次 / 导出两份 / 清两遍），
 * 口径与 promptOnceFor 一致。
 */

const { sendJson, readJsonBody } = require('../shared/http-util');
const { inlineUploadedImageBlocks } = require('./uploads.js');
const { unwrap } = require('./envelope.js');
const { callSessions, mobilePromptRpcId } = require('./rpc.js');
const {
  canonicalDeviceKey, invalidateSessionList, invalidateSessionModels,
  promptOnceFor,
} = require('./session-cache.js');
const { rememberHostAccepted, rememberCommandAccepted, hostAcceptedReceipt, deliveryKeyOf, deliverySourceOf } = require('./delivery-receipts.js');
const { promptErrorObject, MODEL_UNAVAILABLE_ERROR } = require('./history-derive.js');
const { withIdempotency, requestIdOf } = require('./idempotency.js');
const { invoke, UNAVAILABLE: GATEWAY_UNAVAILABLE } = require('./host-bridge/transport.js');
// 命令目录（含「空闲会话按需恢复再问一次」那条路）单列在 command-catalog.js，这里只转出。
const { handleCommands } = require('./command-catalog.js');
// Codex CLI 技能名：App 菜单固定插 `/<name>`，Codex 自己用 `$<name>` 触发。
const { codexCommands } = require('./command-codex.js');
const { selectSessionModel } = require('./host-bridge/session-model.js');
const { recordDeviceRead } = require('./session-last-turn.js');
// 附件单图 / 批量宽高重取的实现与导出面见 session-attachment.js。
const { handleSessionAttachment, handleAttachmentDimsBatch, DIMS_BATCH_MAX } = require('./session-attachment.js');

/**
 * `/send` 的请求体上限（**明文**字节，图片 base64）。
 *
 * 原来是 8MB。协议 v2 的信封让线上变成 4/3，按线上长度直接卡等于砍掉四分之一额度，
 * 所以按 §8.3(9) 抬到 10.7MB；线上那一侧另有 `MAX_SEALED_BODY` 兜着。
 */
const SEND_MAX_BODY = Math.ceil(8 * 1024 * 1024 * 4 / 3);
const { continuationOf, resolveSendContent, continuationError } = require('./send-continuation.js');

/** 仅当 content 恰好为一个文本块时返回其文本，否则 null（带图片/多块不回退命令路径）。 */
function singleTextOf(content) {
  if (!Array.isArray(content) || content.length !== 1) return null;
  const block = content[0];
  if (!block || block.type !== 'text' || typeof block.text !== 'string') return null;
  return block.text;
}

/**
 * 本次发送要临时使用的模型（`{provider, model, reasoningEffort?}`）：App 选完模型不再单独
 * 发切换请求，而是随这一条消息带过来，由这里在**真正提交 prompt 之前**落到会话上。
 *
 * 形状不认识（缺 provider / model）就当没带：老 App 不带这一格，行为与以前完全一致。
 */
function modelSelectionOf(body) {
  const value = body && body.modelSelection;
  if (!value || typeof value !== 'object') return null;
  const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (!provider || !model) return null;
  const reasoningEffort = typeof value.reasoningEffort === 'string' && value.reasoningEffort ? value.reasoningEffort : undefined;
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

/**
 * 经网关执行 slash 命令（commands.execute，桌面 Web 端同一条派发路径：命令注册表命中才执行，
 * 绝不经 session.prompt 发给模型；agent 由 agentId 经同一查找器解析，支持冷会话自动 resume）。
 *
 * args 的键名必须恰好是宿主 descriptor 的 wire 名：scope = agentId，参数 = line +
 * submittedAttachments（encoded images 与 staged file receipts，按提交顺序，纯命令传空数组）。
 * 多一个少一个都是 gateway/arguments-invalid，形状守卫见 test/commands-execute-shape.test.cjs。
 *
 * @returns {execution} 派发成功（undefined=未知命令/语法不符）| {error} 查找或派发失败
 *   | {missing} 网关服务未组合（调用方回退普通消息）
 */
async function executeCommand(ctx, sessionId, line) {
  // 走 host-bridge/transport.js 的 invoke：Peer 身份与「服务/方法不存在」的收敛都在
  // 那里。这里只把「网关没组合」翻成 {missing}，让调用方回退普通消息。
  const called = await invoke(ctx, 'commands', 'execute', { agentId: sessionId, line, submittedAttachments: [] });
  if (called.error) {
    return called.error.code === GATEWAY_UNAVAILABLE.code ? { missing: true } : { error: called.error };
  }
  return { execution: called.value };
}

function commandReceipt(execution) {
  const kind = execution?.result?.kind;
  return { handledAs: 'command', ...(kind === 'success' || kind === 'error' ? { commandResult: kind } : {}) };
}

/** 命中 Codex 技能时把 `/<name> <args>` 改写成 `$<name> <args>`；未命中返回 null。 */
async function codexSkillPrompt(line, codex = codexCommands) {
  const match = /^\/([^\s]+)([\s\S]*)$/.exec(String(line || '').trim());
  if (!match) return null;
  const [, name, rest] = match;
  const items = await codex();
  if (!items.some((item) => item && item.name === name)) return null;
  return `$${name}${rest}`;
}

// 2026-12-25：命令的宿主收下回执与 /session/delivery 回查键对齐，避免重投误判成没送达。
/**
 * POST /api/mobile/v1/session/send（token）
 * 请求体：{sessionId, content:[{type:'text',text} | {type:'image',mediaType,data(base64),name?}], mode?:'queue'|'steer',
 *        modelSelection?:{provider,model,reasoningEffort?}}
 * `modelSelection` 是本次发送要用的模型（App 侧选模型不再单独发切换请求）；提交 prompt 之前先
 * 落到会话上。恰为单个文本块且以 / 开头时派发为 slash 命令（commands.execute，不发给模型，也不应用模型）；
 * 其余原样透传给 harness 的 session.prompt（图片块需模型支持，不支持时错误原样返回）。
 */
function promptOnce(ctx, clientMessageId, payload) {
  const rpcId = mobilePromptRpcId(clientMessageId);
  // 把这一发认回去的身份一起送进宿主的 prompt 请求（`request.requestId`，见
  // host-bridge/endpoints.js）。宿主要是不认识它，user 消息的 `source.rpcId` 就是那个
  // 端点自己生成的 `mobile-prompt-<uuid>` —— App 那边 `clientMessageId` 永远对不上，
  // 只能靠「同文本 + 同图数」猜着认领乐观行（实时帧里的图一旦漏读，张数对不上就彻底认领不了）。
  const request = clientMessageId ? { ...payload, requestId: rpcId } : payload;
  if (!clientMessageId) return callSessions(ctx, 'prompt', request, rpcId);
  // 同一个 clientMessageId 在本会话里只承诺一次：内核重试、以及隔了几分钟用户手点的
  // 那次，都拿同一份结果（口径见 session-cache 的 `promptOnceFor`）。
  return promptOnceFor(ctx, deliveryKeyOf(ctx, payload.sessionId, clientMessageId), () => callSessions(ctx, 'prompt', request, rpcId), rememberHostAccepted);
}

async function handleSend(ctx, req, res, codex = codexCommands) {
  const body = await readJsonBody(req, SEND_MAX_BODY);
  if (!body || typeof body.sessionId !== 'string' || !body.sessionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, content }' } });
  }
  const mode = body.mode;
  if (mode !== undefined && mode !== 'queue' && mode !== 'steer') {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: "mode 必须为 'queue' 或 'steer'" } });
  }
  // 「继续失败的回合」这一档见 send-continuation.js（空 content 只对带 mobile-continue-
  // 前缀的那一发放行，普通空输入仍然挡掉）。
  const continuation = continuationOf(body);
  const resolved = resolveSendContent(body, continuation);
  if (resolved.error) return sendJson(res, 400, { ok: false, error: resolved.error });
  const content = resolved.content;
  if (content.length === 0 && !continuation) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'content 不能为空' } });
  }
  const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  for (const block of content) {
    if (!block || typeof block.type !== 'string') {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'content 块缺少 type' } });
    }
    if (block.type === 'text') {
      if (typeof block.text !== 'string' || !block.text.trim()) {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'text 块内容为空' } });
      }
    } else if (block.type === 'image') {
      // 两种形状都认：老客户端的 `data`（内联 base64），新客户端的 `uploadId`
      // （先走分片上传，再由宿主自己读盘）。后者是为了绕开 `session/send` 那 8 秒预算 ——
      // 4MB 照片内联上传线上接近 7MB，弱网必超时。
      const inline = typeof block.data === 'string' && block.data.length > 0;
      const uploaded = typeof block.uploadId === 'string' && block.uploadId.length > 0;
      if (!IMAGE_TYPES.has(block.mediaType) || (!inline && !uploaded)) {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'image 块需合法 mediaType 与 base64 data 或 uploadId' } });
      }
    } else {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: `不支持的 content 块类型: ${block.type}` } });
    }
  }
  // ── uploadId → 内联字节（实现在 uploads.js：字节本来就是那边落的盘）──
  const uploadExpired = await inlineUploadedImageBlocks(content);
  if (uploadExpired) {
    return sendJson(res, 400, { ok: false, error: { code: 'upload-not-found', message: uploadExpired } });
  }

  // ── Slash 命令派发 ─────────────────────────────────────────────
  // 已知命令：注册表执行（command/run + command/done 随事件流回传），响应标注 handledAs 供
  // 客户端跳过「乐观 pending 气泡 + running 态」；未知命令/语法不符（execute 返回 undefined）
  // 与网关未组合时回退普通消息（对齐桌面 miss 落入默认 sink，`/foo` 仍按文本发送）。
  const singleText = singleTextOf(content);
  if (singleText !== null && singleText.trim().startsWith('/')) {
    const line = singleText.trim();
    const clientMessageId = typeof body.clientMessageId === 'string' ? body.clientMessageId : '';
    // 命令同样按 clientMessageId 去重：传输内核换通道重投同一次发送时，命令绝不能执行第二遍。
    // 口径与普通消息的 promptOnceFor 一致 —— 只有真正派发成功才留下去重记录；未知命令 / 网关
    // 未组合 / 派发失败都释放，允许重投真的再试一次。
    const source = deliverySourceOf(ctx);
    const key = clientMessageId && deliveryKeyOf(ctx, body.sessionId, clientMessageId, '', source);
    const previous = key && hostAcceptedReceipt(ctx, key);
    if (previous) {
      if (!source) return sendJson(res, 503, { ok: false, error: { code: 'response-unknown', message: '暂时无法核对上次投递的接收方' } });
      // 重启后也复用原号的收据。旧收据只证实收下，仍有可能是按普通文本投过的斜杠输入。
      const { delivered, ...handling } = previous;
      return sendJson(res, 200, { ok: true, accepted: delivered, ...handling });
    }
    const runCommand = async () => {
      const outcome = await executeCommand(ctx, body.sessionId, line);
      if (outcome.execution === undefined) return { outcome, result: { ok: false } };
      if (key) rememberCommandAccepted(ctx, key, commandReceipt(outcome.execution));
      return { outcome, result: { ok: true } };
    };
    const dispatched = key ? await promptOnceFor(ctx, key, runCommand) : await runCommand();
    // 未注册的斜杠文本可能已按普通消息成功投过；重放取到的就是原 prompt 信封。
    const outcome = dispatched.outcome || {};
    if (outcome.error) {
      const failure = outcome.error.failure
        || { code: 'command-error', message: outcome.error.message || String(outcome.error), details: {} };
      return sendJson(res, 400, { ok: false, error: failure });
    }
    if (outcome.execution !== undefined) {
      return sendJson(res, 200, { ok: true, accepted: true, ...commandReceipt(outcome.execution) });
    }
    // 仅当宿主命令注册表根本没组合（execute 回 {missing}）时才试 Codex 技能：
    // 这类机器上菜单里的 Codex 技能是按 /<name> 插进草稿的，得翻成 Codex 认的 $<name>。
    if (outcome.missing) {
      const rewritten = await codexSkillPrompt(line, codex);
      if (rewritten) content[0] = { ...content[0], text: rewritten };
    }
  }
  // ── 本次发送携带的模型 ─────────────────────────────────────────
  // App 侧选模型只改本地，切换请求随这一条消息一起到。**必须在 prompt 之前**落到会话上，
  // 这样这一轮的第一步用的就是用户刚选的模型（`agent.model.select` 只作用于尚未准备的那一步）。
  // 旧宿主没有会话级切换接口时必须明确报错：静默沿用会话当前模型会让用户以为选择已生效。
  const modelSelection = modelSelectionOf(body);
  if (modelSelection) {
    const applied = await selectSessionModel(ctx, { sessionId: body.sessionId, ...modelSelection });
    const result = applied && applied.result ? applied.result : null;
    if (result?.ok !== true) {
      const failure = result && result.error
        ? result.error
        : { code: 'session/model-unavailable', message: '所选模型当前不可用', details: modelSelection };
      return sendJson(res, 400, { ok: false, error: continuation ? continuationError(failure) : failure });
    }
    // 模型已经落到会话上：立刻作废这条会话的目录缓存，否则 20 秒 TTL 内
    // GET /session/models 还会把旧的 current / options 发给手机。
    invalidateSessionModels(ctx, req, body.sessionId);
  }

  let promptResponse;
  try {
    promptResponse = await promptOnce(ctx, typeof body.clientMessageId === 'string' ? body.clientMessageId : '', {
      sessionId: body.sessionId,
      // 继续只接受 queue 模式（宿主 `prompt` 对空内容只在这一档放行）。
      ...(continuation ? { mode: 'queue' } : mode !== undefined ? { mode } : {}),
      content,
    });
  } catch (error) {
    const normalized = promptErrorObject(error);
    if (normalized.code === MODEL_UNAVAILABLE_ERROR.code) invalidateSessionModels(ctx, req, body.sessionId);
    return sendJson(res, 400, { ok: false, error: continuation ? continuationError(normalized) : normalized });
  }
  const { error } = unwrap(promptResponse);
  if (error) {
    const normalized = promptErrorObject(error);
    if (normalized.code === MODEL_UNAVAILABLE_ERROR.code) invalidateSessionModels(ctx, req, body.sessionId);
    return sendJson(res, 400, { ok: false, error: continuation ? continuationError(normalized) : normalized });
  }
  sendJson(res, 200, { ok: true, accepted: true });
}

/** POST /api/mobile/v1/session/read（token）{sessionId}：清除完成提醒。 */
async function handleSessionRead(ctx, req, res, fallbackDeviceKey = 'legacy') {
  const body = await readJsonBody(req);
  if (!body || typeof body.sessionId !== 'string' || !body.sessionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId }' } });
  }
  const deviceKey = canonicalDeviceKey(req, fallbackDeviceKey);
  // 只推进这台手机自己的水位；别的手机不跟着清。桌面回执照旧留一笔。
  recordDeviceRead(ctx, deviceKey, body.sessionId);
  sendJson(res, 200, { ok: true, accepted: true });
}

/** POST /api/mobile/v1/session/stop：当前聊天用 {sessionId}，派单用 {target:{sessionId, turn, clientMessageId}}。 */
async function handleStop(ctx, req, res) {
  const body = await readJsonBody(req);
  if (body && Object.hasOwn(body, 'target')) {
    const target = body.target;
    if (Object.hasOwn(body, 'sessionId') || !target || typeof target.sessionId !== 'string' || !target.sessionId
      || !Number.isSafeInteger(target.turn) || target.turn <= 0
      || typeof target.clientMessageId !== 'string' || !target.clientMessageId) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要原会话、轮次和投递号' } });
    }
    // 旧桌面代理会给任何未知动词生成一个函数。只认宿主实际提供的限定接口，不能降为按会话取消。
    const sessions = ctx.apiProxy?.sessions;
    if (!sessions || !Object.hasOwn(sessions, 'cancelTurn') || typeof sessions.cancelTurn !== 'function') {
      return sendJson(res, 409, { ok: false, error: { code: 'target-stop-unavailable', message: '电脑暂不支持按原轮停止，请打开目标会话核对' } });
    }
    const { value, error } = unwrap(await callSessions(ctx, 'cancelTurn', {
      sessionId: target.sessionId, turn: target.turn, requestId: mobilePromptRpcId(target.clientMessageId),
    }));
    if (error || value?.accepted !== true) {
      return sendJson(res, 409, { ok: false, error: error || { code: 'stop-unconfirmed', message: '电脑未确认收到原轮停止请求' } });
    }
    return sendJson(res, 200, { ok: true, accepted: true });
  }
  if (!body || typeof body.sessionId !== 'string') {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId }' } });
  }
  const { error } = unwrap(await callSessions(ctx, 'cancel', { sessionId: body.sessionId }));
  if (error) return sendJson(res, 400, { ok: false, error });
  sendJson(res, 200, { ok: true, accepted: true });
}

/** POST /api/mobile/v1/session/rename（token）{sessionId, title} */
async function handleRename(ctx, req, res) {
  const body = await readJsonBody(req);
  if (!body || typeof body.sessionId !== 'string' || typeof body.title !== 'string' || !body.title.trim()) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, title }' } });
  }
  // 改名结果本身是收敛的（同标题重放得到同一状态），但仍然按 requestId 重放：
  // 重投不该再打一次宿主 RPC，也不该让 App 多等一次往返。
  const outcome = await withIdempotency(ctx, canonicalDeviceKey(req), requestIdOf(req, body), async () => {
    const { value, error } = unwrap(await callSessions(ctx, 'rename', { sessionId: body.sessionId, title: body.title }));
    if (error) return { status: 400, body: { ok: false, error } };
    // 改完名字立刻丢掉列表缓存：App 保存后会马上 load(true)，那一次拉到的如果还是
    // 10 秒窗口内的旧行，用户看到的就是「保存了但侧栏没变」。
    invalidateSessionList(ctx);
    return { status: 200, body: { ok: true, ...value } };
  });
  sendJson(res, outcome.status, outcome.body);
}

/** POST /api/mobile/v1/session/fork（token）{sessionId} → {ok, sessionId(新)} */
async function handleFork(ctx, req, res) {
  const body = await readJsonBody(req);
  if (!body || typeof body.sessionId !== 'string' || !body.sessionId
    || (body.atSeq !== undefined && (!Number.isSafeInteger(body.atSeq) || body.atSeq < 0))) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, atSeq? }' } });
  }
  const payload = { sessionId: body.sessionId,
    ...(body.atSeq === undefined ? {} : { atSeq: body.atSeq, increaseTitle: body.increaseTitle !== false }) };
  // 分叉是**非幂等**写：重投一次就多一个子会话。带 requestId 时重投拿回同一次分叉的 id。
  const outcome = await withIdempotency(ctx, canonicalDeviceKey(req), requestIdOf(req, body), async () => {
    const { value, error } = unwrap(await callSessions(ctx, 'fork', payload));
    if (error) return { status: 400, body: { ok: false, error } };
    // 新分叉出来的会话要立刻出现在列表里。
    invalidateSessionList(ctx);
    return { status: 200, body: { ok: true, ...value } };
  });
  sendJson(res, outcome.status, outcome.body);
}

module.exports = {
  singleTextOf,
  executeCommand,
  promptOnce,
  handleSend,
  handleCommands,
  handleSessionRead,
  handleSessionAttachment,
  handleAttachmentDimsBatch,
  DIMS_BATCH_MAX,
  handleStop,
  handleRename,
  handleFork,
};
