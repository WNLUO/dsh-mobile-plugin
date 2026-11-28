// 2026-11-28：语音 provider 适配器契约与校验，registry / 网关 / 面板只认这一份形状。
// 2026-11-28：能力表为只读条目（capabilityOnly）补「仅手机本地 / 不需密钥 / 不需电脑侧配置」字段。
'use strict';

/**
 * 语音 provider 适配器契约（`docs/voice-input-contract.md` §3 的落地版）。
 *
 * 契约给的是类型注释，这里把「怎么算一个合格适配器」也写成可执行的校验：registry 扫描到
 * 坏文件时只跳过那一个（不让一个写错的适配器把整张能力表拖垮），面板要靠 `configFields`
 * 画表单，网关要靠 `batch` / `streaming` 决定走哪条入口。所以形状必须在一个地方说死。
 *
 * 适配器对象的字段（全部必填，除非另注）：
 *
 * ```js
 * {
 *   id: 'volc',                 // 稳定 id，落配置、能力表、面板
 *   name: '火山引擎豆包',        // 面板显示名
 *   kind: 'cn',                 // cn | intl | local | host
 *   batch: true,                // 支持整段
 *   streaming: true,            // 支持流式
 *   languages: ['zh', 'en'],    // 支持自动检测就把 'auto' 放进去
 *   hotwords: true,             // 能注入热词 / 上下文
 *   maxSeconds: 300,
 *   maxBytes: 8 * 1024 * 1024,
 *   configFields: [{ key: 'apiKey', label: 'API Key', secret: true, required: true }],
 *   ready(config),              // 配置齐了就回 true
 *   async transcribe({ config, audio, hints, signal, log }),  // 回 { text, lang? }
 *   stream({ config, hints, signal, onPartial, onFinal, onError }), // 回 { push, finish, cancel }
 * }
 * ```
 *
 * 几条硬规矩（网关会依赖它们，别在适配器里绕开）：
 *  - 鉴权、签名、重试、超时全在适配器内部；网关只管路由、限额、错误映射与编排。
 *  - 失败一律抛 `protocol.voiceError(code, message)`，不要抛裸 Error（裸 Error 会被网关归成
 *    `voice-failed`，排障时看不出是哪一类）。
 *  - **key 不进日志、不进错误文案**：`message` 会进日志也可能原样回手机。
 *  - `stream()` 在收到 cancel / abort 后不再发回调；取消本身不属于失败。
 */

const { VOICE_ERRORS, voiceError } = require('./protocol.js');

/** 适配器归属。`host` 是委托宿主 `ctx.speechToText` 的内置一家。 */
const PROVIDER_KINDS = Object.freeze(['cn', 'intl', 'local', 'host']);

/**
 * 能力表里一行的状态：
 *  - `available`：已配置好且现在能用（宿主装着语音包 / key 填了）；
 *  - `unconfigured`：适配器存在，但配置缺东西（面板要引导用户填）；
 *  - `unavailable`：配置齐了也跑不了（宿主没装语音包、依赖的服务不可用）。
 * App 只把 `available` 当可选 provider。
 */
const PROVIDER_STATUS = Object.freeze({
  AVAILABLE: 'available',
  UNCONFIGURED: 'unconfigured',
  UNAVAILABLE: 'unavailable',
});

/** 允许出现在 `id` 里的字符：它要进 URL 头（`x-dsh-voice-provider`）与配置文件键。 */
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** 面板能画出来的配置控件类型；不认识的类型直接判适配器不合格，宁可不出表单。 */
const CONFIG_FIELD_TYPES = Object.freeze(['string', 'secret', 'number', 'boolean', 'select']);

// 语种数上限只挡畸形数据（真实 provider 最多几十种，speechmatics 就 33 种），
// 不是功能约束：能力表里这一格原样给 App 做选项。
const MAX_LANGUAGES = 128;
const MAX_CONFIG_FIELDS = 24;
const MIN_MAX_SECONDS = 1;
const MAX_MAX_SECONDS = 600;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

/**
 * 校验一个配置字段声明。
 * `select` 类型必须给 `options`，否则面板画出一个没有选项的下拉框。
 */
function validateConfigField(field) {
  const errors = [];
  if (!isPlainObject(field)) return ['配置字段必须是对象'];
  const key = typeof field.key === 'string' ? field.key.trim() : '';
  if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)) errors.push(`配置字段 key 不合法：${JSON.stringify(field.key)}`);
  if (typeof field.label !== 'string' || field.label.trim() === '') errors.push(`配置字段 ${key} 缺 label`);
  const type = field.type || (field.secret === true ? 'secret' : 'string');
  if (!CONFIG_FIELD_TYPES.includes(type)) errors.push(`配置字段 ${key} 的 type 不认识：${type}`);
  if (type === 'select' && (!Array.isArray(field.options) || field.options.length === 0)) {
    errors.push(`配置字段 ${key} 是 select，但没有 options`);
  }
  if (field.required !== undefined && typeof field.required !== 'boolean') errors.push(`配置字段 ${key} 的 required 必须是布尔`);
  return errors;
}

/**
 * 校验一个适配器对象，回 `{ ok, errors }`。
 *
 * 只校验**形状**，不调用 `ready()`：ready 可能去问宿主 / 读配置，那是 registry 的活。
 * `batch` 与 `streaming` 至少一个为真：两个都假的适配器在能力表里没有任何意义。
 */
function validateProvider(def) {
  const errors = [];
  if (!isPlainObject(def)) return { ok: false, errors: ['适配器必须是对象'] };
  if (!PROVIDER_ID_PATTERN.test(typeof def.id === 'string' ? def.id : '')) {
    errors.push(`id 不合法（要匹配 ${PROVIDER_ID_PATTERN}）：${JSON.stringify(def.id)}`);
  }
  if (typeof def.name !== 'string' || def.name.trim() === '') errors.push('缺 name');
  if (!PROVIDER_KINDS.includes(def.kind)) errors.push(`kind 不认识：${JSON.stringify(def.kind)}`);
  if (typeof def.batch !== 'boolean') errors.push('batch 必须是布尔');
  if (typeof def.streaming !== 'boolean') errors.push('streaming 必须是布尔');
  if (def.batch === false && def.streaming === false) errors.push('batch 与 streaming 不能都为 false');
  if (!Array.isArray(def.languages) || def.languages.length === 0) {
    errors.push('languages 必须是非空数组');
  } else if (def.languages.length > MAX_LANGUAGES) {
    errors.push(`languages 超过 ${MAX_LANGUAGES} 项`);
  } else if (def.languages.some((lang) => typeof lang !== 'string' || !/^[a-z]{2,5}$/.test(lang))) {
    errors.push('languages 里只能放小写语言码（如 zh / en / auto）');
  }
  if (typeof def.hotwords !== 'boolean') errors.push('hotwords 必须是布尔');
  if (!positiveInt(def.maxSeconds) || def.maxSeconds < MIN_MAX_SECONDS || def.maxSeconds > MAX_MAX_SECONDS) {
    errors.push(`maxSeconds 必须是 ${MIN_MAX_SECONDS}~${MAX_MAX_SECONDS} 的整数`);
  }
  if (!positiveInt(def.maxBytes)) errors.push('maxBytes 必须是正整数');
  if (!Array.isArray(def.configFields)) {
    errors.push('configFields 必须是数组（没有配置项就给空数组）');
  } else if (def.configFields.length > MAX_CONFIG_FIELDS) {
    errors.push(`configFields 超过 ${MAX_CONFIG_FIELDS} 项`);
  } else {
    const seen = new Set();
    for (const field of def.configFields) {
      errors.push(...validateConfigField(field));
      const key = field && typeof field.key === 'string' ? field.key : '';
      if (key && seen.has(key)) errors.push(`configFields 里 ${key} 重复了`);
      if (key) seen.add(key);
    }
  }
  if (typeof def.ready !== 'function') errors.push('缺 ready(config)');
  if (def.batch === true && typeof def.transcribe !== 'function') errors.push('batch:true 但没有 transcribe()');
  if (def.streaming === true && typeof def.stream !== 'function') errors.push('streaming:true 但没有 stream()');
  return { ok: errors.length === 0, errors };
}

/**
 * 能力表的一行（严格按契约裁剪，不带 configFields / 密钥这类只该留在电脑侧的东西）。
 * 面板要的字段另走 `providerConfigView`，不要往这条里塞。
 */
function capabilityOf(provider, status) {
  const row = {
    id: provider.id,
    name: provider.name,
    batch: provider.batch === true,
    streaming: provider.streaming === true,
    languages: Array.isArray(provider.languages) ? provider.languages.slice() : [],
    hotwords: provider.hotwords === true,
    maxSeconds: provider.maxSeconds,
    maxBytes: provider.maxBytes,
    status: status || PROVIDER_STATUS.UNAVAILABLE,
  };
  // 只读条目（端侧这种跑在手机上的能力）：多带几格让 App / 面板能显示「仅手机本地，
  // 不需要密钥、不需要电脑侧配置」，同时用 selectable:false 明确它不是可调用的远端 provider。
  if (provider.capabilityOnly === true) {
    row.capabilityOnly = true;
    row.selectable = false;
    row.localOnly = true;
    row.execution = typeof provider.execution === 'string' && provider.execution ? provider.execution : 'on-device';
    row.requiresKey = false;
    row.requiresHostConfig = false;
  }
  return row;
}

/**
 * 问适配器「现在能不能用」。
 *
 * `ready()` 抛错按不可用处理：适配器读配置 / 探宿主时炸了，不该把整张能力表带崩，也不该
 * 假装可用（那会让 App 画出一个点了就失败的按钮）。
 */
function isReady(provider, config) {
  if (!provider || typeof provider.ready !== 'function') return false;
  try {
    return provider.ready(config) === true;
  } catch {
    return false;
  }
}

/** 一个 provider 的状态：配置齐了但宿主侧没有 → `unavailable`，配置不齐 → `unconfigured`。 */
function statusOf(provider, config, hostAvailable = true) {
  if (!hostAvailable) return PROVIDER_STATUS.UNAVAILABLE;
  const declared = Array.isArray(provider.configFields) ? provider.configFields : [];
  const required = declared.filter((field) => field && field.required === true);
  const configObject = isPlainObject(config) ? config : {};
  // 必填项在配置里有没有**非空值**：适配器的 ready() 是最终判据，但先看一眼必填，
  // 免得漏填的适配器把 ready 悄悄判成 true。
  const missing = required.some((field) => {
    const value = configObject[field.key];
    return value === undefined || value === null || value === '';
  });
  if (missing) return PROVIDER_STATUS.UNCONFIGURED;
  return isReady(provider, configObject) ? PROVIDER_STATUS.AVAILABLE : PROVIDER_STATUS.UNCONFIGURED;
}

/**
 * 面板用的配置视图：字段定义 + 当前值（**secret 只给 `set: true/false`，绝不回原文**）。
 * 网关与 registry 不碰这条；它只出现在本机控制面。
 */
function providerConfigView(provider, config) {
  const current = isPlainObject(config) ? config : {};
  const fields = (Array.isArray(provider.configFields) ? provider.configFields : []).map((field) => {
    const secret = field.secret === true || field.type === 'secret';
    const raw = current[field.key];
    return {
      key: field.key,
      label: field.label,
      type: field.type || (secret ? 'secret' : 'string'),
      secret,
      required: field.required === true,
      ...(Array.isArray(field.options) ? { options: field.options.slice(0, 50) } : {}),
      // 秘密只看「设没设」，非秘密原样回（面板要回显 provider 的 endpoint 之类）。
      ...(secret ? { set: typeof raw === 'string' && raw !== '' } : { value: raw === undefined ? '' : raw }),
    };
  });
  return { id: provider.id, name: provider.name, kind: provider.kind, fields };
}

/**
 * 按 `configFields` 收下用户提交的配置：只认声明过的字段，丢掉别的。
 * 空串 = 清掉该字段（面板里把 key 清空就是取消配置）。
 */
function pickConfig(provider, input) {
  const source = isPlainObject(input) ? input : {};
  const out = {};
  for (const field of Array.isArray(provider.configFields) ? provider.configFields : []) {
    if (!field || typeof field.key !== 'string') continue;
    if (!Object.prototype.hasOwnProperty.call(source, field.key)) continue;
    const value = source[field.key];
    if (field.type === 'boolean' || typeof value === 'boolean') { out[field.key] = value === true; continue; }
    if (field.type === 'number') {
      const num = Number(value);
      if (Number.isFinite(num)) out[field.key] = num;
      continue;
    }
    if (typeof value === 'string') out[field.key] = value.trim().slice(0, 4096);
  }
  return out;
}

/** 统一的「这条 provider 现在用不了」错误，网关与适配器共用一句话。 */
function unavailableError(name) {
  return voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, `${name || '该语音服务'}现在不可用`);
}

module.exports = {
  PROVIDER_KINDS,
  PROVIDER_STATUS,
  PROVIDER_ID_PATTERN,
  CONFIG_FIELD_TYPES,
  validateProvider,
  capabilityOf,
  isReady,
  statusOf,
  providerConfigView,
  pickConfig,
  unavailableError,
};
