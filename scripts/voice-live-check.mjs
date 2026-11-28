// 语音厂商真实账号联调：按注册表读九家适配器，用环境变量里的凭据各真跑一次识别，不另写 HTTP 客户端。
// 凭据只从环境变量读，不落盘、不进日志、不进报错，打印前一律打码。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { loadAdapterProviders } = require('../lib/mobile/voice/providers/registry.js');

const ENV_PREFIX = 'DSH_VOICE';
const SUPPORTED_LANGS = ['zh', 'en', 'auto'];
const DEFAULT_LANG = 'auto';
const SAMPLE_RATE = 16000;
const BITS_PER_SAMPLE = 16;
const CHANNELS = 1;
const AUDIO_SECONDS = 1.5;
const WAV_HEADER_BYTES = 44;
const STREAM_CHUNK_MS = 40;
const BATCH_TIMEOUT_MS = 90_000;
const STREAM_TIMEOUT_MS = 60_000;
// 整段厂商在 finish() 之后不会有「收尾回调」以外的东西可等，流式要等余下结果回来。
const QUIET_MS_INTL = 1_000;
// 国内四家的 finish() 是同步的，最终结果靠回调补上；留够它们内部 10 秒收尾计时器的余量。
const QUIET_MS_CN = 16_000;

// 少数厂商的字段在某一路上才用得到（腾讯的 AppID 只在实时识别 URL 里）。
const EXTRA_REQUIRED = Object.freeze({
  tencent: { stream: ['appId'] },
});

// ---------- 音频 ----------

/** 生成 16 kHz / 单声道 / PCM16 的 1.5 秒音频：前 0.3 秒静音，之后是带包络的 440 Hz 正弦。 */
export function makePcm(options = {}) {
  const seconds = Number(options.seconds || AUDIO_SECONDS);
  const samples = Math.round(SAMPLE_RATE * seconds);
  const pcm = Buffer.alloc(samples * (BITS_PER_SAMPLE / 8));
  const startAt = 0.3;
  const endAt = Math.max(startAt, seconds - 0.3);
  for (let i = 0; i < samples; i += 1) {
    const t = i / SAMPLE_RATE;
    if (t < startAt || t >= endAt) continue;
    const fade = Math.min(1, (t - startAt) / 0.02, (endAt - t) / 0.02);
    const value = Math.round(Math.sin(2 * Math.PI * 440 * t) * 8000 * fade);
    pcm.writeInt16LE(value, i * 2);
  }
  return pcm;
}

/** 给上面那段 PCM 套一个合法的 WAV 头；整段接口拿 WAV，流式接口拿裸 PCM。 */
export function makeWav(options = {}) {
  const pcm = makePcm(options);
  const wav = Buffer.alloc(WAV_HEADER_BYTES + pcm.length);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16); // fmt 块长度
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(CHANNELS, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8), 28); // byte rate
  wav.writeUInt16LE(CHANNELS * (BITS_PER_SAMPLE / 8), 32); // block align
  wav.writeUInt16LE(BITS_PER_SAMPLE, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, WAV_HEADER_BYTES);
  return wav;
}

/**
 * 读一段 WAV，校验成我们要的口径（16 kHz / 单声道 / PCM16），返回 PCM 数据。
 * `--wav` 喂什么就给什么，格式不对当场报错，别让厂商那边给一句「音频格式错误」糊过去。
 */
export function parseWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < WAV_HEADER_BYTES) throw new Error('不是合法的 WAV：文件太小');
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是合法的 WAV：缺 RIFF/WAVE 头');
  }
  let format = null;
  let data = null;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > buffer.length) throw new Error(`WAV 的 ${id} 块被截断`);
    if (id === 'fmt ') {
      if (size < 16) throw new Error('WAV 的 fmt 块太短');
      format = {
        audioFormat: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buffer.subarray(body, body + size);
    }
    offset = body + size + (size % 2);
  }
  if (!format) throw new Error('WAV 里没有 fmt 块');
  if (!data) throw new Error('WAV 里没有 data 块');
  if (format.audioFormat !== 1) throw new Error('WAV 不是 PCM 编码');
  if (format.channels !== CHANNELS) throw new Error(`WAV 要单声道，这份是 ${format.channels} 声道`);
  if (format.sampleRate !== SAMPLE_RATE) throw new Error(`WAV 要 ${SAMPLE_RATE} Hz，这份是 ${format.sampleRate} Hz`);
  if (format.bitsPerSample !== BITS_PER_SAMPLE) throw new Error(`WAV 要 ${BITS_PER_SAMPLE} bit，这份是 ${format.bitsPerSample} bit`);
  if (data.length === 0) throw new Error('WAV 里没有音频数据');
  if (data.length % 2 !== 0) throw new Error('WAV 的 PCM 数据不是偶数长度');
  return { ...format, pcm: Buffer.from(data) };
}

/** 从磁盘读 `--wav` 指定的录音；整段给 WAV 本身，流式给解出来的 PCM。 */
export function loadWavAudio(filePath) {
  let buffer = null;
  try {
    buffer = readFileSync(filePath);
  } catch (error) {
    throw new Error(`读不到 ${filePath}（${error && error.code ? error.code : 'IO 错误'}）`);
  }
  const parsed = parseWav(buffer);
  return { wav: buffer, pcm: parsed.pcm };
}

// ---------- 凭据 ----------

/** 面板/配置里的字段键 → 环境变量名：volc.apiKey → DSH_VOICE_VOLC_API_KEY。 */
export function envVarName(providerId, fieldKey) {
  const providerPart = String(providerId).toUpperCase().replace(/[^A-Za-z0-9]+/g, '_');
  const fieldPart = String(fieldKey)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase();
  return `${ENV_PREFIX}_${providerPart}_${fieldPart}`;
}

/** 打码：只留前两位，其余固定六个星号；短串一个字符都不留。 */
export function maskSecret(value) {
  const text = String(value == null ? '' : value);
  if (!text) return '';
  if (text.length < 8) return '*'.repeat(Math.max(4, text.length));
  return `${text.slice(0, 2)}******`;
}

/** 把消息里出现的凭据原样替换掉——上游错误正文偶尔会回显 key。 */
export function redactSecrets(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const secret of secrets || []) {
    if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[已打码]');
  }
  return out;
}

function pickMode(provider, requested) {
  if (requested === 'stream') return provider.streaming ? 'stream' : 'unsupported';
  if (provider.batch) return 'batch';
  return provider.streaming ? 'stream' : 'unsupported';
}

function requiredFieldKeys(provider, mode) {
  const keys = provider.configFields.filter((field) => field.required === true).map((field) => field.key);
  const extras = (EXTRA_REQUIRED[provider.id] && EXTRA_REQUIRED[provider.id][mode]) || [];
  for (const key of extras) if (!keys.includes(key)) keys.push(key);
  return keys;
}

function normalizeLang(lang) {
  const value = String(lang || DEFAULT_LANG).trim().toLowerCase();
  return SUPPORTED_LANGS.includes(value) ? value : DEFAULT_LANG;
}

/**
 * 纯函数：判断某家这次是「跑」还是「跳过」，并把配置从环境变量里拼好。
 * 缺凭据在这里就已经落成 skip，不会走到网络——脚本空凭据扫全表时也不会发一个请求。
 */
export function resolveRun(provider, options = {}) {
  const env = options.env || process.env;
  const mode = pickMode(provider, options.mode || 'auto');
  if (mode === 'unsupported') {
    return {
      action: 'skip',
      mode: null,
      missing: [],
      reason: '该厂商不支持流式识别，--stream 下跳过',
    };
  }

  const config = {};
  const secrets = [];
  for (const field of provider.configFields) {
    const name = envVarName(provider.id, field.key);
    const raw = env[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const value = String(raw).trim();
    config[field.key] = value;
    if (field.secret === true) secrets.push(value);
  }

  const missing = requiredFieldKeys(provider, mode)
    .filter((key) => config[key] === undefined)
    .map((key) => envVarName(provider.id, key));
  if (missing.length > 0) return { action: 'skip', mode, missing, secrets: [], config: {} };

  const requestedLang = normalizeLang(options.lang);
  const notes = [];
  let lang = requestedLang;
  // 短音频整段接口里有些厂商只认具体语言（Azure），auto 换默认语种，并在结果行里说清楚。
  if (lang === 'auto' && mode === 'batch' && !provider.languages.includes('auto')) {
    lang = 'zh';
    notes.push('该厂商整段不支持自动语种，按 zh 验证');
  }
  return { action: 'run', mode, lang, notes, config, secrets };
}

function adapterList() {
  return loadAdapterProviders();
}

/** 注册表里全部适配器 id，按注册表顺序（--all 与守卫都从这里读，不手抄清单）。 */
export function allProviderIds() {
  return adapterList().map((provider) => provider.id);
}

// ---------- 参数 ----------

function usageError(message) {
  const error = new Error(message);
  error.usage = true;
  return error;
}

function addProviderIds(target, raw) {
  const known = allProviderIds();
  for (const piece of String(raw).split(',')) {
    const id = piece.trim().toLowerCase();
    if (!id) continue;
    if (!known.includes(id)) throw usageError(`不认识的厂商 id：${id}（可选：${known.join('、')}）`);
    if (!target.includes(id)) target.push(id);
  }
}

/** 解析命令行；不认识的参数和不认识的厂商 id 都当用法错误（退出码 2）。 */
export function parseArgs(argv) {
  const options = { providers: [], all: false, lang: DEFAULT_LANG, mode: 'auto', help: false, wav: '' };
  const rest = [...argv];
  while (rest.length > 0) {
    const arg = rest.shift();
    if (arg === '--all') {
      options.all = true;
    } else if (arg === '--stream') {
      options.mode = 'stream';
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg.startsWith('--provider=')) {
      addProviderIds(options.providers, arg.slice('--provider='.length));
    } else if (arg === '--provider') {
      const value = rest.shift();
      if (!value) throw usageError('--provider 后面要跟厂商 id');
      addProviderIds(options.providers, value);
    } else if (arg.startsWith('--lang=')) {
      setLang(options, arg.slice('--lang='.length));
    } else if (arg === '--lang') {
      const value = rest.shift();
      if (!value) throw usageError('--lang 后面要跟 zh / en / auto');
      setLang(options, value);
    } else if (arg.startsWith('--wav=')) {
      options.wav = arg.slice('--wav='.length).trim();
      if (!options.wav) throw usageError('--wav= 后面要跟 WAV 文件路径');
    } else if (arg === '--wav') {
      const value = rest.shift();
      if (!value) throw usageError('--wav 后面要跟 WAV 文件路径');
      options.wav = value;
    } else {
      throw usageError(`不认识的参数：${arg}`);
    }
  }
  if (options.all) options.providers = allProviderIds();
  if (!options.help && options.providers.length === 0) {
    throw usageError('至少要选一家：--provider=<id> 或 --all');
  }
  return options;
}

function setLang(options, raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (!SUPPORTED_LANGS.includes(value)) throw usageError(`--lang 只支持 ${SUPPORTED_LANGS.join(' / ')}`);
  options.lang = value;
}

function usageText() {
  const lines = [
    '用法：node scripts/voice-live-check.mjs [选项]',
    '',
    '  --provider=<id>    选一家，可重复或逗号分隔',
    '  --all              跑注册表里的全部厂商',
    `  --lang=zh|en|auto  识别语种，默认 ${DEFAULT_LANG}`,
    '  --stream           强制走流式（默认整段优先：支持整段的走整段，只有流式的厂商自动走流式）',
    '  --wav=<路径>       用这段真人录音（16 kHz / 单声道 / PCM16 WAV）替代内置正弦音；',
    '                     带了它就要求识别文本非空才算通过',
    '  --help             显示这段说明',
    '',
    '凭据只从环境变量读，缺哪家报哪家的变量名；缺凭据算跳过，不算失败。',
    '每家要哪些变量（变量名 = DSH_VOICE_<厂商>_<配置字段>）：',
  ];
  for (const provider of adapterList()) {
    const names = provider.configFields
      .filter((field) => field.required === true)
      .map((field) => envVarName(provider.id, field.key));
    lines.push(`  ${provider.id.padEnd(12)} ${names.join('  ')}`);
  }
  lines.push('');
  lines.push('退出码：0 = 没有失败（含全部跳过）；1 = 至少一家失败；2 = 参数错误。');
  return lines.join('\n');
}

// ---------- 真跑 ----------

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** 等 promise，但最多等 ms；超时回 fallback，且一定清掉计时器（别让计时器把进程吊着）。 */
function raceQuiet(promise, ms, fallback) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function withTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label}在 ${Math.round(timeoutMs / 1000)} 秒内没有结论`);
      error.code = 'voice-timeout';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 整段：WAV 直接交给适配器的 transcribe。 */
async function runBatch(provider, plan, audio) {
  const signal = AbortSignal.timeout(BATCH_TIMEOUT_MS);
  try {
    const result = await provider.transcribe({
      config: plan.config,
      audio: audio.wav,
      hints: { lang: plan.lang },
      signal,
      log: plan.log,
    });
    return { text: String((result && result.text) || '') };
  } catch (error) {
    if (isNoSpeech(error)) {
      return { text: '', emptyReason: `整段接口已应答，但没有识别出文本（${redactSecrets(error.message, plan.secrets)}）` };
    }
    throw error;
  }
}

/**
 * 流式：PCM 按 40 ms 一包喂 push，再 finish 收结果。
 * 适配器的 finish() 在国内外两套实现里语义不同（同步 / 返回 Promise），这里两种都等。
 */
async function runStream(provider, plan, audio) {
  const signal = AbortSignal.timeout(STREAM_TIMEOUT_MS);
  const pcm = audio.pcm;
  const chunkBytes = Math.round((SAMPLE_RATE * (BITS_PER_SAMPLE / 8) * STREAM_CHUNK_MS) / 1000);
  const finals = [];
  let partial = '';
  let failure = null;
  let notify = null;
  const settled = new Promise((resolve) => { notify = resolve; });
  const onFinal = (text) => {
    const value = String(text == null ? '' : text);
    if (value) finals.push(value);
    notify();
  };
  const onError = (error) => {
    failure = error || new Error('流式识别失败');
    notify();
  };

  const session = provider.stream({
    config: plan.config,
    hints: { lang: plan.lang },
    signal,
    onPartial: (text) => { partial = String(text == null ? '' : text); },
    onFinal,
    onError,
    log: plan.log,
  });
  if (!session || typeof session.push !== 'function' || typeof session.finish !== 'function') {
    throw new Error('适配器没有返回可用的流式句柄');
  }
  const isIntl = Boolean(session.ready && typeof session.ready.then === 'function');

  try {
    let seq = 0;
    for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
      if (failure) break;
      session.push(pcm.subarray(offset, offset + chunkBytes), seq);
      seq += 1;
      await sleep(STREAM_CHUNK_MS);
    }
    if (!failure) {
      let finishPromise = null;
      try {
        finishPromise = session.finish();
      } catch (error) {
        failure = error;
      }
      if (!failure && finishPromise && typeof finishPromise.then === 'function') {
        try {
          await finishPromise;
        } catch (error) {
          failure = failure || error;
        }
      }
    }
    if (failure) throw failure;

    // finish 之后等收尾回调：国外实现会在 finish 里等连接关闭，国内实现靠内部计时器补结果。
    const quietMs = isIntl ? QUIET_MS_INTL : QUIET_MS_CN;
    const raced = await raceQuiet(settled.then(() => true), quietMs, false);
    if (failure) throw failure;
    if (raced) return { text: finals.join('') };
    return { text: finals.join('') || partial, emptyReason: '流式会话已结束，但没有收到定稿文本' };
  } finally {
    if (typeof session.cancel === 'function') {
      try { session.cancel(); } catch { /* 连接已经断了 */ }
    }
  }
}

/** 适配器对「服务端正常应答但没有识别文本」的统一说法：鉴权与协议已经通了，不算失败。 */
function isNoSpeech(error) {
  const message = String((error && error.message) || '');
  // 45000002 是火山对静音/无有效语音的错误码，脚本生成的是一段正弦音，会撞上。
  return Boolean(error) && error.code === 'voice-invalid-audio' && /没有识别到|未识别到|静音|空音频|45000002/.test(message);
}

function errorText(error, secrets) {
  const code = (error && error.code) || 'voice-failed';
  const status = error && (error.status || error.statusCode);
  const statusPart = status ? ` HTTP ${status}` : '';
  const message = redactSecrets((error && error.message) || String(error), secrets);
  return `${code}${statusPart}${message ? ` ${message}` : ''}`;
}

/** 跑一家；返回给 formatResult / 守卫用的纯数据。 */
export async function checkProvider(provider, options = {}) {
  const plan = resolveRun(provider, options);
  const base = { id: provider.id, name: provider.name, mode: plan.mode };
  if (plan.action === 'skip') {
    return {
      ...base,
      status: 'skip',
      missing: plan.missing || [],
      reason: plan.reason || '',
      detail: plan.missing && plan.missing.length
        ? `缺环境变量 ${plan.missing.join('、')}`
        : plan.reason || '跳过',
    };
  }

  const log = options.debug ? (message) => console.error(`  [${provider.id}] ${redactSecrets(String(message), plan.secrets)}`) : undefined;
  const audio = options.audio || { wav: makeWav(), pcm: makePcm() };
  const strict = Boolean(options.strict);
  const startedAt = Date.now();
  try {
    const run = plan.mode === 'stream' ? runStream : runBatch;
    const outcome = await withTimeout(
      run(provider, { ...plan, log }, audio),
      (plan.mode === 'stream' ? STREAM_TIMEOUT_MS : BATCH_TIMEOUT_MS) + 5_000,
      `${provider.name}识别`,
    );
    const text = String(outcome.text || '').trim();
    if (strict && !text) {
      const step = outcome.emptyReason
        || (plan.mode === 'stream' ? '流式会话已结束，但没有收到文本' : '整段接口已应答，但没有识别出文本');
      return {
        ...base,
        status: 'fail',
        ms: Date.now() - startedAt,
        text: '',
        notes: plan.notes || [],
        masked: maskSecret(plan.secrets[0] || ''),
        detail: `--wav 要求识别文本非空，${step}`,
      };
    }
    return {
      ...base,
      status: text ? 'pass' : 'pass-empty',
      ms: Date.now() - startedAt,
      text,
      notes: plan.notes || [],
      masked: maskSecret(plan.secrets[0] || ''),
    };
  } catch (error) {
    return {
      ...base,
      status: 'fail',
      ms: Date.now() - startedAt,
      notes: plan.notes || [],
      masked: maskSecret(plan.secrets[0] || ''),
      detail: errorText(error, plan.secrets),
    };
  }
}

function summarize(results) {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const result of results) {
    if (result.status === 'fail') failed += 1;
    else if (result.status === 'skip') skipped += 1;
    else passed += 1;
  }
  return { total: results.length, passed, failed, skipped };
}

/** 跑一批厂商（按传入顺序）。缺凭据的那家不发起任何请求。 */
export async function runChecks(options = {}) {
  const env = options.env || process.env;
  const providers = adapterList();
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const ids = Array.isArray(options.providers) && options.providers.length > 0
    ? options.providers
    : providers.map((provider) => provider.id);
  const results = [];
  for (const id of ids) {
    const provider = byId.get(id);
    if (!provider) {
      results.push({ id, name: id, status: 'fail', detail: '注册表里没有这家厂商' });
      continue;
    }
    results.push(await checkProvider(provider, {
      env,
      mode: options.mode || 'auto',
      lang: options.lang || DEFAULT_LANG,
      debug: Boolean(options.debug),
      audio: options.audio || null,
      strict: Boolean(options.strict),
    }));
  }
  return { results, summary: summarize(results) };
}

// ---------- 输出 ----------

export function formatResult(result) {
  const status = result.status === 'fail' ? 'FAIL' : result.status === 'skip' ? 'SKIP' : 'PASS';
  const id = String(result.id).padEnd(13);
  const mode = result.mode === 'stream' ? '流式' : result.mode === 'batch' ? '整段' : '----';
  const elapsed = result.ms ? `${(result.ms / 1000).toFixed(1)}s`.padEnd(6) : '      ';
  const notes = Array.isArray(result.notes) && result.notes.length > 0 ? `${result.notes.join('；')}；` : '';
  const credential = result.masked ? `凭据 ${result.masked}  ` : '';
  let detail = result.detail || '';
  if (result.status === 'pass' || result.status === 'pass-empty') {
    detail = result.text
      ? `文本：${result.text}`
      : '无文本（鉴权与协议通过，正弦音没有语音内容）';
  } else if (result.status === 'fail') {
    detail = `错误：${detail}`;
  }
  return `${status}  ${id} ${mode}  ${elapsed}${credential}${notes}${detail}`.trimEnd();
}

export function formatSummary(summary) {
  return `汇总：${summary.passed} 家通过、${summary.failed} 家失败、${summary.skipped} 家缺凭据`;
}

// ---------- 入口 ----------

async function main(argv) {
  let options = null;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!error.usage) throw error;
    console.error(`参数错误：${error.message}`);
    console.error('用 --help 看用法。');
    return 2;
  }
  if (options.help) {
    console.log(usageText());
    return 0;
  }
  let audio = null;
  if (options.wav) {
    try {
      audio = loadWavAudio(options.wav);
    } catch (error) {
      console.error(`音频文件有问题：${error.message}`);
      console.error('要求是 16 kHz / 单声道 / PCM16 的 WAV。');
      return 2;
    }
  }
  const debug = process.env.DSH_VOICE_DEBUG === '1';
  const { results, summary } = await runChecks({
    providers: options.providers,
    mode: options.mode,
    lang: options.lang,
    debug,
    audio,
    strict: Boolean(options.wav),
  });
  for (const result of results) console.log(formatResult(result));
  console.log(formatSummary(summary));
  return summary.failed > 0 ? 1 : 0;
}

function isDirectEntry() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(entry).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      console.error(`运行失败：${redactSecrets((error && error.message) || String(error), [])}`);
      process.exitCode = 1;
    });
}
