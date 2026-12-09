/** 手机切模型先打宿主网关的会话级选择（权威，宿主后台会把默认存到电脑，这是它的既定语义），只在宿主没这个方法时才退回 agent.model.select。 */
'use strict';
const { ok, fail, invokeEnvelope } = require('./transport.js');

const HOST_NO_MODEL_SWITCH = '这台电脑的宿主不支持切换模型，请更新 DSH 后重试';

function hostUnsupportedModelSwitch() {
  return fail({ code: 'host-unsupported', message: HOST_NO_MODEL_SWITCH });
}

async function selectSessionModel(ctx, payload) {
  try {
    const selected = { provider: payload.provider, model: payload.model,
      ...(payload.reasoningEffort ? { reasoningEffort: payload.reasoningEffort } : {}) };
    // 0.2.1 起宿主把会话选择装在 agent.ctx 的 installModelSelection 上，Agent 已没有 model：
    // 旧的 agent.model.select 探针恒假，手机选完模型后每条带 modelSelection 的消息都被判成
    // host-unsupported 而 400（缺陷 3191）。网关 descriptor 明示 session/selectModel 是
    // 「显式恢复会话后选一个 Session-local 模型、后台存默认」，正是手机该走的正路。
    // 只有它明确「方法不存在」（更老宿主，收敛成 host-unavailable）才退回旧路径。
    const viaHost = await invokeEnvelope(ctx, 'session', 'selectModel', { request: { sessionId: payload.sessionId, ...selected } });
    const failure = viaHost && viaHost.result && viaHost.result.error;
    if (!failure || failure.code !== 'host-unavailable') return viaHost;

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
    // 旧宿主没有 model 对象、或模型对象没有 select：没有会话级切换入口，明确失败，
    // 不假装切成功——调用方会据此提示用户，而不是继续用会话原模型（3159 语义保留）。
    if (!agent || !agent.model || typeof agent.model.select !== 'function') {
      return hostUnsupportedModelSwitch();
    }
    // 网关已做过会话级选择和模型校验，网关成功路径直接采信它返回的 selected；
    // 只有退回旧路径时才自己核一遍本地目录。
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
