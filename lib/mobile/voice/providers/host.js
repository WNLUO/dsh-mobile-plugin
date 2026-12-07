// 2026-11-28：内置 host 适配器——委托宿主已装载的官方语音识别（零配置那一路）。
'use strict';

/**
 * `host` provider：把识别交给**宿主已经装好的**语音包。
 *
 * 官方 DSH 的 `ctx.speechToText` 是「provider 注册制、`resolve()` 固定选一家」：已发布的两家
 * 是 `sensevoice-local`（本地、带语种识别）与 `deepseek-asr`（云端、走账号，无需单独配置）。
 * 插件这边不复刻它们的鉴权与重试，只做一次转交 —— 这样用户**登录了 DeepSeek 就能用语音**，
 * 不需要在面板里填任何 key；宿主侧换了实现（换了 provider 或模型）插件也不用跟着改。
 *
 * 宿主没装语音包时 `ready()` 回 false，能力表里这一格是 `unavailable`，面板据此显示
 * 「宿主未安装语音识别」，不画填 key 的输入框（它没有可填的东西）。
 *
 * ## 为什么留一层 bridge 而不是直接摸 ctx
 *
 * 适配器契约里没有 ctx（`transcribe({config, audio, hints, signal})`），而宿主服务是
 * 运行时对象。`createHostBridge(ctx)` 把「怎么问宿主」收在一个小对象里，适配器本体就是
 * 纯逻辑、测试可以用假的 bridge 整段仿真，不碰真宿主。
 */

const { VOICE_ERRORS, voiceError } = require('../protocol.js');
const { PROVIDER_STATUS } = require('../voice-provider.js');

/** 官方两家 provider 的展示名。认不出来（将来换了实现）就用宿主那家自己的 id。 */
const HOST_PROVIDER_NAMES = Object.freeze({
  'sensevoice-local': '本机 SenseVoice',
  'deepseek-asr': 'DeepSeek 云端识别',
});

/**
 * 从插件 ctx 取宿主语音服务。
 *
 * 两种取法都试：0.2.x 之后服务走 `ctx.get(name)`；老宿主 / 测试里也可能直接挂在 ctx 上。
 * 取不到就是 null —— 「宿主没装语音包」是正常状态，不是错误。
 */
function hostSpeechService(ctx) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get('speechToText');
      if (service) return service;
    }
  } catch { /* 服务不存在时 ctx.get 会抛，按没有处理 */ }
  // 本插件没有声明 `speechToText` 的注入（它是可选服务：声明了会变成「宿主没装就永远起不来」），
  // 于是自己这个 fiber 上 `ctx.get` / `ctx.speechToText` 都会被 cordis 拒。根上下文不受这条
  // 限制，服务本身注册在根上，从那里取一次。
  try {
    const root = ctx.root;
    if (root && typeof root.get === 'function') {
      const service = root.get('speechToText');
      if (service) return service;
    }
  } catch { /* 取不到就是没有 */ }
  // 直接读属性这条只在没声明 inject 的上下文里会抛（cordis 的
  // “cannot get property … without inject”）。宿主没装语音包是正常状态，
  // 但没声明 inject 是取法的问题：两种都要按「没有」处理，不能让面板整页 400。
  try {
    const direct = ctx.speechToText;
    return direct && typeof direct === 'object' ? direct : null;
  } catch {
    return null;
  }
}

/**
 * 宿主语音服务的传输口。
 *
 * 宿主契约（见 `docs/voice-input-plan.md` §1.2）只说了 `resolve()` 固定选一家、两家都只支持
 * 整段；具体方法签名在插件这一侧不可靠，所以这里按「先问服务、再问 provider」的顺序取：
 * 服务自己有 `transcribe` 就调服务，否则 `resolve()` 拿到 provider 再调它的。**只做这一层
 * 适配，不做重试**（宿主自己已经处理好超时与失败语义）。
 *
 * @param {object} ctx 插件 ctx
 * @param {(msg: string, ...rest: any[]) => void} [log]
 */
function createHostBridge(ctx, log = () => {}) {
  const service = hostSpeechService(ctx);
  const available = Boolean(service) && (
    typeof service.transcribe === 'function'
    || typeof service.resolve === 'function'
  );

  /** 选中的宿主 provider（懒解析、失败缓存；宿主服务是进程级对象，不会中途换）。 */
  let resolved = null;
  let resolveFailed = false;
  async function resolveProvider() {
    if (resolved || resolveFailed) return resolved;
    try {
      // 0.2.x 的注册表 `resolve(request)` 返回 `{ provider, audio, language }`，而更早的宿主
      // 直接返回 provider 本身；两种形状都收下（传空对象在旧宿主上等价于不带参数）。
      const picked = typeof service.resolve === 'function' ? await service.resolve({}) : service;
      const provider = picked && typeof picked === 'object' && picked.provider ? picked.provider : picked;
      if (!provider) { resolveFailed = true; return null; }
      resolved = provider;
      return resolved;
    } catch (error) {
      resolveFailed = true;
      log('语音：宿主 speechToText.resolve() 失败', error && error.message ? error.message : error);
      return null;
    }
  }

  function providerIdOf(provider) {
    if (!provider || typeof provider !== 'object') return '';
    // 注册表里 provider 的形状是 `{ info: { id }, transcribe }`；旧宿主可能是 `{ id }`。
    const direct = typeof provider.id === 'string' && provider.id ? provider.id : '';
    if (direct) return direct;
    const info = provider.info;
    return info && typeof info.id === 'string' ? info.id : '';
  }

  return {
    available,
    /** 宿主那边的 provider id（官方两家是 sensevoice-local / deepseek-asr，未知时为空串）。 */
    async providerId() {
      return providerIdOf(await resolveProvider());
    },
    /**
     * 整段识别。`audio` 是 WAV Buffer；回 `{ text, lang? }`。
     *
     * 宿主没装语音包 / 解析不出 provider → `voice-provider-unavailable`；宿主自己抛出的错
     * 原样往上抛（网关按 `code` 映射，宿主没给码就落到 `voice-failed`）。
     */
    async transcribe({ audio, signal }) {
      if (!available) throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, '宿主没有安装语音识别');
      const provider = await resolveProvider();
      if (!provider) throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, '宿主语音识别的 provider 不可用');
      // 0.2.x：先是 `resolve({ audio })` 拿到 spec，再 `transcribe(spec, signal)`。
      // 旧宿主：直接 `provider.transcribe(audio, { signal })`。两种都试，先新后旧。
      if (typeof service.transcribe === 'function' && typeof service.resolve === 'function') {
        try {
          const spec = await service.resolve({ audio });
          if (spec && spec.provider) {
            const result = await service.transcribe(spec, signal || new AbortController().signal);
            return normalizeHostResult(result);
          }
        } catch (error) {
          log('语音：宿主注册表识别失败，改用 provider 调用', error && error.message ? error.message : error);
        }
      }
      const target = provider && typeof provider.transcribe === 'function' ? provider : service;
      if (!target || typeof target.transcribe !== 'function') {
        throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, '宿主语音识别的 provider 不可用');
      }
      // 取消要能传下去：宿主 provider 若认 signal 就跟着停，不认也只是多跑完一次。
      const result = await target.transcribe(audio, signal ? { signal } : {});
      return normalizeHostResult(result);
    },
  };
}

/** 宿主回包形状收敛：`{text}` / `{result:{text}}` / 字符串三种都见过，统一成契约形状。 */
function normalizeHostResult(result) {
  const raw = result && typeof result === 'object' ? result : {};
  const text = typeof result === 'string'
    ? result
    : (typeof raw.text === 'string' ? raw.text : (raw.result && typeof raw.result.text === 'string' ? raw.result.text : ''));
  if (!text) throw voiceError(VOICE_ERRORS.FAILED, '宿主语音识别没有返回文本');
  const lang = typeof raw.lang === 'string' && raw.lang ? raw.lang
    : (raw.result && typeof raw.result.lang === 'string' && raw.result.lang ? raw.result.lang : undefined);
  return { text, ...(lang ? { lang } : {}) };
}

/**
 * 造 host 适配器。registry 每次建网关时调一次，bridge 里已经钉住了这一代的 ctx。
 *
 * @param {ReturnType<typeof createHostBridge>} bridge
 */
function createHostProvider(bridge) {
  const hostBridge = bridge || { available: false };
  return {
    id: 'host',
    name: '宿主语音识别',
    kind: 'host',
    // 官方两家都只支持整段：`stream` 那条由网关内部攒成整段再送、只发 final（契约 §2）。
    batch: true,
    streaming: false,
    // 语言由宿主 provider 自判；官方云端只报 auto，本地 SenseVoice 带语种识别。
    languages: ['auto', 'zh', 'en', 'ja', 'ko'],
    // 官方两家都不支持热词 / 上下文（`docs/voice-input-plan.md` §1.2），别假装支持。
    hotwords: false,
    maxSeconds: 120,
    maxBytes: 8 * 1024 * 1024,
    // 没有任何需要用户填的配置：登录 DeepSeek 或装本地语音包就可用。
    configFields: [],
    ready() {
      return hostBridge.available === true;
    },
    async transcribe({ audio, signal, log }) {
      const result = await hostBridge.transcribe({ audio, signal });
      if (typeof log === 'function') log(`语音：host 识别 ${result.text.length} 字`);
      return result;
    },
    /** 不支持流式；给一个明确的失败而不是让网关误以为能走 `stream`。 */
    stream() {
      throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, '宿主语音识别不支持流式');
    },
    /** 面板要展示「现在绑到了宿主哪一家」（认不出来就是空串）。 */
    hostProviderId: () => (typeof hostBridge.providerId === 'function' ? hostBridge.providerId() : Promise.resolve('')),
    status: () => (hostBridge.available ? PROVIDER_STATUS.AVAILABLE : PROVIDER_STATUS.UNAVAILABLE),
  };
}

module.exports = {
  createHostBridge,
  createHostProvider,
  hostSpeechService,
  normalizeHostResult,
  HOST_PROVIDER_NAMES,
};
