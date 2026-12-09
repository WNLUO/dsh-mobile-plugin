/** 手机模型选择等待宿主服务就绪，只写当前会话；缺能力时如实说明这台电脑的宿主不支持切换。 */
'use strict';
const { ok, fail } = require('./transport.js');

const HOST_NO_MODEL_SWITCH = '这台电脑的宿主不支持切换模型，请更新 DSH 后重试';

function hostUnsupportedModelSwitch() {
  return fail({ code: 'host-unsupported', message: HOST_NO_MODEL_SWITCH });
}

async function selectSessionModel(ctx, payload) {
  try {
    let controller = ctx.get && ctx.get('sessionController');
    let llm = ctx.get && ctx.get('llm');
    // 与网关流一致：启动或就地重载期间服务可能晚于移动路由出现，等待后重新读取。
    if (!controller || !llm) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      controller = ctx.get && ctx.get('sessionController');
      llm = ctx.get && ctx.get('llm');
    }
    if (!controller || !llm) {
      return fail({ code: 'host-unavailable', message: '宿主模型服务尚未就绪，请稍后重试' });
    }
    if (typeof controller.resolveAgent !== 'function') {
      return hostUnsupportedModelSwitch();
    }
    const resolved = await controller.resolveAgent(payload.sessionId);
    if (resolved.error) return fail(resolved.error);
    const agent = resolved.agent;
    // 宿主 Agent 没有 model 对象，或模型对象没有 select：这台宿主没有会话级切换入口，
    // 不能假装切成功——调用方会据此提示用户，而不是继续用会话原模型。
    if (!agent || !agent.model || typeof agent.model.select !== 'function') {
      return hostUnsupportedModelSwitch();
    }
    const selected = { provider: payload.provider, model: payload.model,
      ...(payload.reasoningEffort ? { reasoningEffort: payload.reasoningEffort } : {}) };
    const providers = llm.listProviders();
    const models = providers.some((provider) => provider.id === selected.provider)
      ? await llm.listModels(selected.provider) : [];
    if (!models.some((model) => model.id === selected.model)) {
      return fail({ code: 'session/model-unavailable', message: 'Select an available model before sending a message.',
        details: { provider: selected.provider, model: selected.model } });
    }
    await llm.resolveCallConfig(selected);
    agent.model.select(selected);
    return ok({ selected: { ...selected } });
  } catch (error) {
    return fail(error, 'session/model-unavailable');
  }
}

module.exports = { selectSessionModel };
