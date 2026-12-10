// 2026-12-11：POST 多认一格 `mode`（live / note），用来分别设「实时听写 / 语音消息」的默认项。
// 2026-11-28：插件面板「语音」页的本机接口——provider 列表 / 默认项 / 填 key / 限额用量。
'use strict';

/**
 * 面板（本机浏览器）用的语音配置接口：`GET|POST /api/relay/voice/config`。
 *
 * 手机的移动 API 只有能力表与识别入口，**不碰配置**；provider 选择与各家 key 全留在电脑上
 * （契约 §5：App 不得出现任何厂商配置项）。这条挂在控制面前缀下，注册在
 * `lib/routes/control-plane.js` 并套那里的 `localOnly` —— 与其它面板接口同一档来源限制
 * （拒绝经中转 / 局域网代理转发来的请求），不在本文件里另写一份判定。
 *
 * 安全口径：
 *  - secret 字段只回 `set: true/false`，原文不出电脑（`providerConfigView` 里做掉）；
 *  - POST 只收声明过的字段（`pickConfig`），不认字段名就是丢弃，不往配置里写任意键；
 *  - 不提供「读某家的 key」这条路 —— 面板不需要回显，用户要换就是整段重填。
 */

const { sendJson, readJsonBody } = require('../../shared/http-util.js');
const { voiceGatewayFor, noteContext } = require('./runtime.js');
const { PROVIDER_STATUS } = require('./voice-provider.js');

function log(...args) {
  try { console.warn('[dsh-mobile-plugin] [voice]', ...args) } catch { /* 日志不反噬 */ }
}

/** 一次 POST 的字段上限：面板就那几个输入框，超过这个数一定是构造出来的包。 */
const MAX_PANEL_BODY = 64 * 1024;

/** 两个语音模式；`mode` 只跟 `default` 搭配，缺省 `live`（老面板不带这一格，行为不变）。 */
const VOICE_MODES = Object.freeze(['live', 'note']);

/**
 * POST 体：`{ enabled?, default?, mode?, provider?, config? }`，可只带其中一部分。
 * 返回归一后的补丁；有非法项就回 400（面板知道自己在提交什么，静默忽略会让人以为存上了）。
 */
function normalizePatch(body) {
  const patch = {};
  if (body && typeof body.enabled === 'boolean') patch.enabled = body.enabled;
  if (body && typeof body.default === 'string') patch.default = body.default.trim();
  if (body && typeof body.mode === 'string') {
    const mode = body.mode.trim();
    if (!VOICE_MODES.includes(mode)) return { error: `mode 只能是 ${VOICE_MODES.join(' / ')}` };
    patch.mode = mode;
  }
  if (body && typeof body.provider === 'string') patch.provider = body.provider.trim();
  if (body && body.config !== undefined) {
    if (body.config === null || typeof body.config !== 'object' || Array.isArray(body.config)) {
      return { error: 'config 必须是对象' };
    }
    patch.config = body.config;
  }
  return { patch };
}

/**
 * 本机面板的语音配置。
 *
 * @param {object} ctx 插件 ctx（host provider 要问宿主的 speechToText）
 * @param {object} req
 * @param {object} res
 */
async function handleVoicePanelConfig(ctx, req, res) {
  noteContext(ctx);
  try {
    const gateway = voiceGatewayFor(ctx);

    if (String(req.method || 'GET').toUpperCase() === 'GET') {
      return sendJson(res, 200, gateway.panelView());
    }

    const body = await readJsonBody(req, MAX_PANEL_BODY);
    const { patch, error } = normalizePatch(body);
    if (error) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: error } });

    if (patch.enabled !== undefined) gateway.setEnabled(patch.enabled);
    if (patch.default !== undefined && patch.default) gateway.setDefault(patch.default, patch.mode);
    if (patch.provider !== undefined && patch.provider) {
      // config 跟着 provider 一起提交：面板一次只改「当前选中的那家」。
      if (patch.config !== undefined) gateway.setProviderConfig(patch.provider, patch.config);
    } else if (patch.config !== undefined) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '改配置要带 provider' } });
    }
    return sendJson(res, 200, gateway.panelView());
  } catch (error) {
    // 宿主 web 服务器对 handler 抛错只回一个没有正文的 400（见 control-plane.js 里同一处
    // 教训）。这里自己兜住：把原因转成 JSON 回给面板，日志里留一条，别让整页变成空白 400。
    const code = error && error.code === 'voice-provider-missing' ? 'voice-provider-missing' : 'voice-failed';
    log('语音面板配置口失败：', error && error.message ? error.message : error);
    return sendJson(res, code === 'voice-provider-missing' ? 404 : 500, {
      ok: false,
      error: { code, message: error && error.message ? error.message : '保存失败' },
    });
  }
}

module.exports = { handleVoicePanelConfig, normalizePatch, MAX_PANEL_BODY, PROVIDER_STATUS };
