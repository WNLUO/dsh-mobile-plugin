// 2026-11-28：端侧 provider 适配器——能力声明与「本地优先」编排；识别本身在手机上执行。
// 2026-11-28：标成只读能力条目进能力表（capabilityOnly），不参与 gateway 的 provider 选择。
'use strict';

/**
 * `ondevice` provider：端侧模型（sherpa-onnx + SenseVoice）的**能力声明**。
 *
 * 它不执行识别：模型跑在手机上，App 直连原生 `DSHVoiceOnDevice`（见 `docs/voice-ondevice.md`），
 * 音频不出手机。插件这侧没有模型句柄，也没有「把音频送回手机」的通道（网关输入方向只有手机 →
 * 电脑），所以 `transcribe` / `stream` **明确抛不可用**而不是假装能调 —— 网关据此不会把音频路由给它。
 *
 * 那它为什么存在：`/voice/capabilities` 要有 `ondevice` 这一行，App 才知道能力名、流式还是整段、
 * 语种范围，界面才画得出「离线识别」开关；把「本地优先」写成可执行的 `planLocalFirst()`（可用就
 * 本地出字，否则按配置顺序上云，离线且没模型时明确让用户装模型，不静默失败）；面板要展示「不需要
 * key、不经网络」。手机上真正的接线在 App：`services/voice/ondevice.ts` 与 `services/speech.ts`。
 *
 * `registry.js` 把 `providers/local/**` 读成只读能力条目（要求 `capabilityOnly: true`）：只出现在
 * 能力表与面板、不参与网关选择；被点名选中时报「只能在手机本地执行」。
 */

const { VOICE_ERRORS, voiceError } = require('../../protocol.js');
const { PROVIDER_STATUS } = require('../../voice-provider.js');

/** 端侧能干的活：SenseVoice 一份模型同时出文本、语种、标点与 ITN。 */
const ON_DEVICE_FEATURES = Object.freeze({
  punctuation: true,
  itn: true,
  langDetect: true,
  diarization: false,
});

/** 端侧能认的语种（SenseVoiceSmall 的 LID 集合）；'auto' 表示不用用户先选。 */
const ON_DEVICE_LANGUAGES = Object.freeze(['auto', 'zh', 'en', 'ja', 'ko', 'yue']);

/**
 * 本地优先的编排规则（纯函数，不碰网络、不碰配置存储）。
 *
 * `planLocalFirst` 只回答「这一轮按什么顺序试」，不执行任何一家：
 *  - 端侧模型在这台手机上可用 → 只走 `ondevice`，音频不出手机；
 *  - 端侧不可用但在线 → 走云端 provider 的既有顺序；
 *  - 端侧不可用且离线 → 空数组 + 一条「去装端侧模型」的说明，App 据此提示而不是干等超时。
 *
 * @param {{onDeviceReady?: boolean, online?: boolean, cloudProviders?: string[]}} input
 * @returns {{ order: string[], local: boolean, notice: string|null }}
 */
function planLocalFirst(input = {}) {
  const onDeviceReady = input.onDeviceReady === true;
  const online = input.online !== false;
  const cloud = Array.isArray(input.cloudProviders)
    ? input.cloudProviders.filter((id) => typeof id === 'string' && id && id !== 'ondevice')
    : [];

  if (onDeviceReady) return { order: ['ondevice'], local: true, notice: null };
  if (online) return { order: cloud, local: false, notice: null };
  return {
    order: [],
    local: false,
    notice: '当前离线，手机上还没有安装端侧识别模型；装一次即可离线使用。',
  };
}

/** 插件侧调用端侧执行时的统一错误：说清楚「执行在手机上」，别让人以为电脑能代跑。 */
function onDeviceOnlyError() {
  return voiceError(
    VOICE_ERRORS.PROVIDER_UNAVAILABLE,
    '端侧识别在手机上执行，插件侧不接收也不转发音频；请由 App 直接调用本地模块',
  );
}

const onDeviceProvider = {
  id: 'ondevice',
  name: '本机离线识别',
  kind: 'local',
  /**
   * 只读能力条目：出现在能力表 / 面板里（给 App 与用户看「手机上有这条能力」），但不是
   * 网关可调用的远端 provider。registry 据此把它放进只读清单，`availableIds` /
   * `defaultId` / `resolveProvider` 都不会选中它。
   */
  capabilityOnly: true,
  // 手机本地既能整段也能边说边出字；能力声明照实写，执行不在这条适配器里。
  batch: true,
  streaming: true,
  languages: ON_DEVICE_LANGUAGES.slice(),
  // SenseVoice 不带热词（声纹与词库都不在端侧这条链上），别假装支持。
  hotwords: false,
  // 端侧按内存划上限：单段 5 分钟、8 MiB 以内，超过由 App 分段。
  maxSeconds: 300,
  maxBytes: 8 * 1024 * 1024,
  // 不需要任何配置：模型是 App 按需下载的，密钥更不存在。
  configFields: [],
  /** 端侧能力由 App 在手机上判断；插件侧只回答「这条能力有没有被关闭」。 */
  ready(config) {
    return !config || config.enabled !== false;
  },
  /**
   * 面板/能力表里的状态：这条 provider 永远是 `available` —— 它声明的是「手机端有这条通道」，
   * 不是「这台电脑现在能代跑」。手机上没有模型时由 App 的 `planLocalFirst` 判成不可用并降级；
   * 插件这边替它判会把「换一台手机」的情况判错。
   */
  status() {
    return PROVIDER_STATUS.AVAILABLE;
  },
  async transcribe() {
    throw onDeviceOnlyError();
  },
  stream() {
    throw onDeviceOnlyError();
  },
  /** 额外的事实，给面板文案用（不是契约字段，网关不依赖它）。 */
  execution: 'on-device',
  features: ON_DEVICE_FEATURES,
  planLocalFirst,
};

module.exports = onDeviceProvider;
module.exports.planLocalFirst = planLocalFirst;
module.exports.ON_DEVICE_LANGUAGES = ON_DEVICE_LANGUAGES;
module.exports.ON_DEVICE_FEATURES = ON_DEVICE_FEATURES;
module.exports.onDeviceOnlyError = onDeviceOnlyError;
