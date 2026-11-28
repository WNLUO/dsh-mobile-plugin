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

/** 一次 POST 的字段上限：面板就那几个输入框，超过这个数一定是构造出来的包。 */
const MAX_PANEL_BODY = 64 * 1024;

/**
 * POST 体：`{ enabled?, default?, provider?, config? }`，可只带其中一部分。
 * 返回归一后的补丁；有非法项就回 400（面板知道自己在提交什么，静默忽略会让人以为存上了）。
 */
function normalizePatch(body) {
  const patch = {};
  if (body && typeof body.enabled === 'boolean') patch.enabled = body.enabled;
  if (body && typeof body.default === 'string') patch.default = body.default.trim();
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
  {
    // 这一层括号只为把「读视图」与「写视图」两个分支的局部变量收在一起，逻辑与外面无差别。
  let gateway;
  try {
    gateway = voiceGatewayFor(ctx);
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: { code: 'voice-failed', message: error && error.message ? error.message : '语音服务没起来' } });
  }

  if (String(req.method || 'GET').toUpperCase() === 'GET') {
    return sendJson(res, 200, gateway.panelView());
  }

  const body = await readJsonBody(req, MAX_PANEL_BODY);
  const { patch, error } = normalizePatch(body);
  if (error) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: error } });
  try {
    if (patch.enabled !== undefined) gateway.setEnabled(patch.enabled);
    if (patch.default !== undefined && patch.default) gateway.setDefault(patch.default);
    if (patch.provider !== undefined && patch.provider) {
      // config 跟着 provider 一起提交：面板一次只改「当前选中的那家」。
      if (patch.config !== undefined) gateway.setProviderConfig(patch.provider, patch.config);
    } else if (patch.config !== undefined) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '改配置要带 provider' } });
    }
  } catch (saveError) {
    // 适配器 / 配置存储抛的错带 code；这里原样转成 JSON，面板按码取词。
    const code = saveError && saveError.code === 'voice-provider-missing' ? 'voice-provider-missing' : 'bad-request';
    return sendJson(res, code === 'voice-provider-missing' ? 404 : 400, {
      ok: false,
      error: { code, message: saveError && saveError.message ? saveError.message : '保存失败' },
    });
  }
    return sendJson(res, 200, gateway.panelView());
  }
}

module.exports = { handleVoicePanelConfig, normalizePatch, MAX_PANEL_BODY, PROVIDER_STATUS };
