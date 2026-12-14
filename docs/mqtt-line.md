# MQTT 保底线路

这是自动档绝对队尾的一条兜底线路：电脑侧插件连到公共 MQTT broker 的 WSS，手机把请求发到同一个 broker，插件收到后转发给本机移动 API（`127.0.0.1:lanPort`），再把响应发回 broker。前面几条线路（局域网直连、FRP、ZeroNews、Cloudflare 等）都不通时才轮到它——它不挑网络环境，只要设备能出网就能用。

**它只送文字。** 图片、附件、交付文件、打包下载、分片上传这些二进制大件一律不走 MQTT：公共 broker 单包上限一般 1MB 上下，超了会被断链，手机只能等到请求超时。App 侧按请求路径把这类请求从 MQTT 候选里剔掉；只剩 MQTT 可用时直接回「这条线路只能送文字」，而不是发出去等超时。电脑侧再兜一道：正文超过 512KB 的请求或响应当场回 413，不把大包丢给 broker。

## 线路形状

运行时把每个连上的节点各上报一条普通通用线路，全部排在清单最后：

```json
[
  { "url": "wss://broker-cn.emqx.io:8084/mqtt", "name": "MQTT 国内", "transport": "mqtt" },
  { "url": "wss://broker.emqx.io:8084/mqtt", "name": "MQTT 海外", "transport": "mqtt" }
]
```

顺序由内置 broker 表决定，手机按这个顺序逐条试；哪条能拨由手机自己的失败账本决定。电脑侧全断时这几条随心跳一起消失。

## 网络池：按平台各连一条

同一个公共平台内部的节点是**互通**的：实测在 EMQX 国内节点发布一条消息，EMQX 海外节点上的订阅者也收得到。同一平台连两个节点，同一条请求就会被转发两遍、响应也回来两遍。不同平台之间则互不相通（实测 HiveMQ、Mosquitto 都收不到 EMQX 上的消息）。

所以池子按「平台」分组，**每组只连一个节点，不同组各连一条**，同时在线的有：

| 组 | 候选（按序，连第一个通的） | 显示名 |
| --- | --- | --- |
| EMQX | `broker-cn` → `broker.emqx.io` | MQTT EMQX（国内） / MQTT EMQX 海外 |
| HiveMQ | `broker.hivemq.com:8884` | MQTT HiveMQ |
| Mosquitto | `test.mosquitto.org:8081` | MQTT Mosquitto |

这样国内用户和海外用户拿到的都是同一份池子：手机逐条实测，谁快走谁；某一家挂了或变慢，另外两家还在，不用重新配对。分组表在 `lib/mqtt/provision.cjs` 的 `BROKER_GROUPS`，候选顺序在同一文件的 `BROKERS`；要加公共 broker，往 `BROKERS` 加一条即可——若它是已知平台就进对应组，否则统一进「其它」组当候选，不会单独多占一条常驻连接。地址必须是 `wss://` 开头的 MQTT over WSS 端点。没有面板配置项。

## 关掉这条线路

自建中转 / 局域网直连、明确不需要兜底的用户，在本机 `~/.dsh/relay.json` 里加 `"mqttFallback": false` 并重启 DeepSeek Harness 即可：装配层不建 runner、不拉远端 broker 清单、不连公共 broker，上次连着留下的线路状态也会清掉，手机不会再收到拨不通的 MQTT 候选。只有显式 `false` 算关，老配置和坏值都按开——没有中转的用户照旧保留这条保底。不要改包里的 `provision.cjs` / `wiring.cjs`，插件自动更新会覆盖；这个开关落在 relay.json，升级不会丢。

热重载时装配层会先停掉上一代的所有会话再起新的 —— 旧会话不 stop 会继续占着 broker 订阅，同样会造成一条请求被转两遍。

## Topic 与信封

topic 两端各自从 `instanceId` 派生，不下发、不重新配对：

- 请求：`dsh/<instanceId>/mqtt/req`
- 响应：`dsh/<instanceId>/mqtt/resp`

请求信封 `{ v:1, id, method, path, headers, body }`，响应信封 `{ v:1, id, status, headers, body, seq, final }`，正文是 base64。HTTP 头原样透传（含鉴权头）。SSE 响应同一 id 多条、seq 递增、末条 `final:true`，body 是本次增量字节。多个手机、多个请求靠 id 区分，互不串。

MQTT 用 QoS 0、clean session，不落盘会话。

## 大小上限

单条消息的正文上限是 512KB（`MAX_BODY_BYTES`）。超限的请求在入口就回 413，超限的响应（含 SSE 单条分片）也回 413，正文是一小段纯文本。这是保守值：正文还要 base64（涨三分之一），加上信封仍留在公共 broker 默认单包上限以内。

长会话、大 JSON 这类「文字但很大」的响应仍可能撞上限，此时会明确报超限而不是无声断流。真要支持这类响应，需要三端一起把非 SSE 响应也做分片，这一版没做。

## 取舍：凭据经过公共 broker

会话正文本身就是 v2 密文，broker 只能看到密文字节，看不到内容；但 HTTP 头（包括鉴权头）是明文经过 broker 的。这意味着**凭据会经过第三方公共 broker**。这是用户知情接受的取舍，第一版不额外加一层加密。介意这一点的场景应换用自建 broker 或走前面几条线路。

## 限制

- 不新增依赖：WSS 用包里已有的 `ws@8.23.1`（Node v26 的全局 WebSocket 也可兜底），MQTT 报文在 `lib/mqtt/protocol.cjs` 手写。
- 只走现有 `customRoutes` 上报，不动移动 API 契约、不新增端点。
- 没有手机配置口：就绪与否完全由电脑侧运行时决定，不能手动开关。
- 状态里的 `requestCount` / `lastForwardMs` / `avgForwardMs` 是电脑侧转发耗时（不含 broker 那两程），排查「延迟大」时用来区分是链路慢还是本机移动 API 慢。
- 换实例号（`instanceId`）后 topic 会变，下一次连接会按新号订阅/回发；已经连着的这条要等下次重连或重启才切过去。
- 请求头里的逐跳字段（`connection` 等）按契约原样透传，不对上游做额外改写。
