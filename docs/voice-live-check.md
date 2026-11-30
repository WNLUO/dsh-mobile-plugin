<!-- 拿真账号把九家语音厂商挨个真调一次的工具与说明。 -->
# 语音厂商真实账号联调

`scripts/voice-live-check.mjs` 用注册表里的九家适配器（`lib/mobile/voice/providers/**`）真调一次
厂商接口，补「只在本地 loopback 仿真里测过」的缺口：签名、地域、鉴权头、错误码字段这些细节，
只有拿真账号跑一遍才知道对不对。

脚本自己只做四件事：从环境变量拼配置、生成一段 WAV/PCM、调适配器、把结果打一行。HTTP 客户端、
签名、组帧、结果解析全部走适配器本体——不在脚本里另写一套，否则测出来的不是要上线的那份代码。

## 跑一遍

在 `dsh-mobile-plugin/` 目录下：

```sh
export DSH_VOICE_VOLC_API_KEY='...'
node scripts/voice-live-check.mjs --provider=volc --stream

# 指定几家、指定语种
node scripts/voice-live-check.mjs --provider=volc,tencent --lang=zh

# 全跑一遍（缺凭据的自动跳过）
node scripts/voice-live-check.mjs --all

# 看用法与每家要哪些变量（清单从注册表现算，不手抄）
node scripts/voice-live-check.mjs --help
```

参数：

- `--provider=<id>`：选一家，可重复或逗号分隔，id 是注册表里的 id。
- `--all`：跑注册表里全部适配器（`host` 是内置适配器、不需要凭据，不在这个清单里）。
- `--lang=zh|en|auto`：默认 `auto`。
- `--stream`：强制走流式。默认整段优先：支持整段的走整段，只有流式的厂商（阿里 / 讯飞 / 火山）
  自动走流式。
- `--wav=<路径>`：用一段真人录音（16 kHz / 单声道 / PCM16 WAV）替代内置正弦音。带了就切严格口径：
  **识别文本非空才算 PASS**，没出字记 FAIL 并说明是整段还是流式没出字；文件格式不对直接报参数错误
  （退出码 2）。
- `--help`。

### 凭据

只从环境变量读，变量名 = `DSH_VOICE_<厂商>_<配置字段>`，和面板上那一格同名（字段键转大写下划线）。
不落盘、不写进日志、不写进错误信息；结果行里的凭据只露前两位（`ab******`），上游错误正文里
回显的原样 key 也会被替换成 `[已打码]`。`--help` 会把每家的必填变量现算出来打印。

输出是每家一行，最后一行汇总：

```
PASS  volc          流式  1.2s  凭据 ab******  文本：你好
PASS  deepgram      整段  0.8s  凭据 sk******  无文本（鉴权与协议通过，正弦音没有语音内容）
FAIL  aliyun        流式  1.4s  凭据 LT******  错误：voice-provider-unavailable 阿里云令牌获取失败 403 InvalidAccessKeyId.NotFound
SKIP  azure         整段        缺环境变量 DSH_VOICE_AZURE_API_KEY
汇总：1 家通过、1 家失败、7 家缺凭据
```

退出码：`0` = 没有失败（全部跳过也算 0）；`1` = 至少一家失败；`2` = 参数错误。

### PASS 的两种意思

- **有文本**：服务端真的转写出了字。
- **无文本**：服务端正常应答、鉴权与协议都通过了，只是这段音频（0.3 秒静音 + 0.9 秒 440 Hz 正弦）
  没有语音内容。整段厂商回「没有识别到语音」或空结果，流式厂商 finish 后没有 final 文本，都记这一种。

带 `--wav` 时只剩一种 PASS：拿到文本。服务端应答了但没出字记 FAIL，行里写明是整段接口应答后没出字，
还是流式会话结束仍没有定稿文本。正弦音只验「接口通不通」；真实账号验识别效果（口音、方言、噪声、
热词）要拿自己的真人录音跑 `--wav`，脚本不往仓库里塞录音夹具。

脚本自带的正弦音固定 1.5 秒；`--stream` 下每 40 ms 喂一包 PCM（16000 Hz、单声道、16 bit）。整段超时
90 秒，流式 60 秒；`DSH_VOICE_DEBUG=1` 会额外把适配器自己的日志打到 stderr（只有请求 id、模型、字节数，
没有 key）。

## 凭据清单

必填（其余都有默认值）：

```
volc         DSH_VOICE_VOLC_API_KEY
xfyun        DSH_VOICE_XFYUN_APP_ID  DSH_VOICE_XFYUN_API_KEY
tencent      DSH_VOICE_TENCENT_SECRET_ID  DSH_VOICE_TENCENT_SECRET_KEY  [流式再加 DSH_VOICE_TENCENT_APP_ID]
aliyun       DSH_VOICE_ALIYUN_ACCESS_KEY_ID  DSH_VOICE_ALIYUN_ACCESS_KEY_SECRET  DSH_VOICE_ALIYUN_APP_KEY
deepgram     DSH_VOICE_DEEPGRAM_API_KEY
assemblyai   DSH_VOICE_ASSEMBLYAI_API_KEY
openai       DSH_VOICE_OPENAI_API_KEY
azure        DSH_VOICE_AZURE_API_KEY
speechmatics DSH_VOICE_SPEECHMATICS_API_KEY
```

可选：地域、地址、模型、引擎、热词候选这些字段全部同规则（`DSH_VOICE_<厂商>_<字段>`），例如
`DSH_VOICE_AZURE_REGION`、`DSH_VOICE_TENCENT_REGION`、`DSH_VOICE_DEEPGRAM_MODEL`、
`DSH_VOICE_ALIYUN_REGION`、`DSH_VOICE_OPENAI_EPHEMERAL`、`DSH_VOICE_SPEECHMATICS_OPERATING_POINT`、
`DSH_VOICE_AZURE_LID_LOCALES`。拿不准就跑 `--help`。

## 逐家要点

### 火山引擎豆包（volc）

- 控制台开「豆包语音 → 大模型流式语音识别」，建应用拿 **API Key**。默认资源 ID
  `volc.bigasr.sauc.duration`（时长版）；开的不是这个资源要设 `DSH_VOICE_VOLC_RESOURCE_ID`。
- 计费按音频时长（小时）：流式 2.0 后付费约 1 元/小时，旧 1.0 约 4.5 元/小时；控制台有试用额度
  （常见 20 小时 / 半年，要手动点【试用】领），以控制台为准。
- 实现上的坑：**只有流式**；鉴权全在 WebSocket 握手头（`X-Api-Key` / `X-Api-Resource-Id` /
  `X-Api-Request-Id` / `X-Api-Sequence: -1`），不是 query；音频是 16 kHz PCM 裸流，要按它自己的
  二进制帧头（消息类型 + flags + 4 字节长度）分包，结束时发 LAST 帧；错误在二进制错误帧里
  （45000151 鉴权、45000081 并发/限流、45000002 静音/空音频）。
- 真跑最可能挂的：资源 ID 与开通的产品对不上（45000151）；纯正弦音被判静音（45000002，脚本记“无文本”）。

### 讯飞实时语音转写（xfyun）

- 开的是「实时语音转写 RTASR」，**不是**语音听写 WebAPI；应用里拿 **AppID + APIKey**，同一套要同时填。
- 计费按转写时长 + 路数；控制台可领新用户免费时长（常见最多一路 50 小时、一年有效，以控制台为准）。
- 实现上的坑：签名 `signa = Base64(HmacSHA1(apiKey, MD5(appid + ts)))`，参数全放 URL query；
  `ts` 是从 1970-01-01 起的秒数（10 位，不是毫秒）；音频是每 40 ms 一包的二进制 PCM 裸流帧，
  结束标记是直接发一条内容为 `{"end": true}` 的二进制帧（不套 JSON、不塞 base64）；
  `lang` 只认 `cn` / `en`，`auto` 落回中文；结果 `data` 是 JSON 字符串，解析后按
  `cn.st.rt[].ws[].cw[].w` 逐句取字，`st.type=0` 是定稿、`1` 是中间结果。
- 真跑最可能挂的：拿「语音听写」的 appid/apiKey 来连 RTASR，握手多半 401；应用没开通 RTASR 服务。

### 腾讯云（tencent）

- 控制台开通「语音识别」，**SecretId / SecretKey** 在访问管理（CAM）拿；子账号要 ASR 权限。
  流式还要 **AppID**。
- 计费：一句话识别每月 5000 次免费，实时识别每月免费时长（小时）；超出按音频时长后付费，以计费页为准。
- 实现上的坑：整段走一句话识别 `SentenceRecognition`，TC3-HMAC-SHA256、region 默认 `ap-shanghai`、
  音频必须是 WAV，**上限 60 秒 / 3 MB**；流式要 AppID 拼在 URL path 里，签名把参数按字典序拼成
  `k=v&...` 再做 HMAC-SHA1，URL 里再单独 encode。
- 真跑最可能挂的：实时识别签名对不上（适配器签名串用未编码的参数值，若服务端按编码后的串校验会
  直接拒）；`auto` 走 `16k_zh`，纯英文音频可能识别为空。

### 阿里云（aliyun）

- 智能语音交互控制台建项目拿 **AppKey**；**AccessKeyId / AccessKeySecret** 在 RAM 拿，需要 NLS 权限；
  地域与项目一致（默认 `cn-shanghai`）。
- 计费：新用户开通后有 3 个月试用版；实时识别按推流时长计费（多路叠加），以控制台为准。
- 实现上的坑：**要先换 token**——用 AccessKey 走 `CreateToken`（RPC 风格签名，HMAC-SHA1，
  key 是 `AccessKeySecret + "&"`），拿到 NLS 令牌再连 NLS WebSocket；适配器按
  「AccessKeyId + 地域」进程内缓存令牌到过期前 60 秒（有效期以 CreateToken 返回为准，通常 24 小时）；
  连上后还要在 start 消息里带 AppKey。
- 真跑最可能挂的：AccessKey 和 NLS 项目不在一处/地域填错（403）；没开通商用或试用并发为 0。

### Deepgram（deepgram）

- 控制台建 API Key。计费按音频秒/分钟，新账号 $200 额度，以官网为准。
- 实现上的坑：鉴权头是 `Authorization: Token <key>`（不是 `Bearer`）；整段走 `/v1/listen` 用
  `nova-3`，Flux 模型只有流式（`/v2/listen`），拿 flux 跑整段会被适配器直接拒；整段 `auto` 用
  `detect_language`，流式 `auto` 用 `language=multi`；热词在 nova-3 上是 `keyterm`。
- 真跑最可能挂的：key 属于别的项目/被吊销（401）；代理或地域导致连不上。

### AssemblyAI（assemblyai）

- 控制台拿 API Key。计费按音频小时，新账号 $50 额度；免费档流式每分钟限 5 个新连接。
- 实现上的坑：整段是异步任务——先 `/v2/upload` 上传拿 `upload_url`，再建 transcript 轮询；鉴权头
  直接放 key（没有前缀）；流式默认模型 `universal-streaming-english` 只适合英文，中文要
  `DSH_VOICE_ASSEMBLYAI_MODEL=universal-streaming-multilingual`；结束发 `Terminate` 后还要读到
  `Termination` 才收最后一段。
- 真跑最可能挂的：用默认英文模型跑中文，只出英文乱码或空结果；上传/轮询被网络中间件拦。

### OpenAI（openai）

- platform 控制台拿 API Key；按音频分钟计费，没有免费额度（账号要有余额）。
- 实现上的坑：整段是 multipart 上传；流式默认先换 ephemeral token（`/v1/realtime/client_secrets`），
  账号没这个端点/权限时会失败，可设 `DSH_VOICE_OPENAI_EPHEMERAL=false` 直接用 API key 连；
  Realtime 转录只收 24 kHz PCM16，适配器内部把网关的 16 kHz 线性插值升到 24 kHz；流式靠
  `input_audio_buffer.commit` 触发转写，finish 后等 `completed` 事件。
- 真跑最可能挂的：换临时令牌被拒（模型/权限没开），改用 `EPHEMERAL=false` 验证；模型名不存在。

### Azure AI Speech（azure）

- 建「语音服务」资源，拿「密钥 1/2」；**region 必须与资源所在区域一致**（默认 `eastasia`）。
  F0 免费档每月 5 小时，语音按秒计费。
- 实现上的坑：短音频整段接口**必须指定语言**，`--lang=auto` 时脚本按 `zh` 验证并在结果行注明；
  流式要先拿订阅密钥换 Bearer（`/sts/v1.0/issueToken`），再发「2 字节大端头长度 + 头字段 + PCM」
  的自定义帧；`auto` 依赖候选语言（默认中英日韩等 7 个，可用 `DSH_VOICE_AZURE_LID_LOCALES` 改）；
  整段上限 60 秒。
- 真跑最可能挂的：region 填错（401/404）；订阅密钥与区域不匹配（换令牌 401）。

### Speechmatics（speechmatics）

- 控制台拿 API Key；计费按音频小时，免费每月 480 分钟；key 与区域绑定，默认
  batch 走 `asr.api.speechmatics.com`、实时走 `eu2.rt.speechmatics.com`，用别的区域要改地址。
- 实现上的坑：整段是 multipart 建 job（config + 音频）→ 轮询状态 → 取 `json-v2` 转写稿；实时要先发
  `StartRecognition`，收到 `RecognitionStarted` 之前的音频要本地攒着，结束发 `EndOfStream`、等
  `EndOfTranscript` 再 `CloseStream`；`operating_point=enhanced` 精度高、计费贵，`standard` 便宜。
- 真跑最可能挂的：key 是别的区域（实时连接被拒）；job 一直 `rejected`（音频格式/编码不被接受）。

## 本机跑通 ≠ 真机跑通

这个脚本证明的是「厂商侧的 key、签名、鉴权头、组帧、结果解析对得上」。手机端到端还差这些，
任何一条都能让真机失败而本机全绿：

- 采集侧：麦克风权限、录音格式是否真是 16 kHz / 单声道 / PCM16，端上分帧与 seq 头是否按契约。
- 传输侧：WS 升级的设备凭据、E2EE 信封、中转/tailcat 透传、弱网与切网（Wi-Fi ↔ 蜂窝）时的断连重连。
- 产品侧：流式首包延迟、partial 上屏是否卡顿、`stop` 之后 final 是否一定回来、切后台被系统杀掉。
- 宿主/配置侧：面板里填的 key 是否真的落到适配器（不是只存在 App 本地）、宿主语音包有没有装。

所以：本机 PASS 只用来排除「key 填错、签名对不上、账号没开通」；真机仍要按
`docs/voice-input-contract.md` 的 WS 路由实测一遍，两边都绿才算打通。

## 排障

- 某家 FAIL：行里有契约错误码（`voice-*`）、HTTP 状态、厂商错误码与原文；凭据已打码，可放心贴出来。
- 全部 SKIP：按行里给的变量名对照上面的清单，`--help` 能再算一遍。
- 想看得更细：`DSH_VOICE_DEBUG=1 node scripts/voice-live-check.mjs --provider=xxx`，适配器日志走
  stderr，不会混进结果行。
- 想验真实识别效果：`node scripts/voice-live-check.mjs --all --wav=/path/to/录音.wav`，手机录一段 16 kHz
  单声道 PCM16 的 WAV 即可；格式不对脚本会直接说哪一项不符。
- 文里的额度与价格是 2026-11 的口径，开通/计费前以各家控制台为准。
