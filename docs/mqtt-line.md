# MQTT 保底线路

这是自动档绝对队尾的一条兜底线路：电脑侧插件连到公共 MQTT broker 的 WSS，手机把请求发到同一个 broker，插件收到后转发给本机移动 API（`127.0.0.1:lanPort`），再把响应发回 broker。前面几条线路（局域网直连、FRP、ZeroNews、Cloudflare 等）都不通时才轮到它——它不挑网络环境，只要设备能出网就能用。

## 线路形状

运行时上报为一条普通通用线路，排在清单最后：

```json
{ "url": "wss://broker-cn.emqx.io:8084/mqtt", "name": "MQTT", "transport": "mqtt" }
```

同一台设备只有一个当前 broker：内置列表按序尝试，第一个握成功的作为当前线路上报；全断时三格状态一起清空，这条线路随心跳消失。

## Broker 可换

第一版内置两家公共 EMQX 节点：

- `wss://broker-cn.emqx.io:8084/mqtt`（国内，腾讯云上海节点）
- `wss://broker.emqx.io:8084/mqtt`（海外）

列表在 `lib/mqtt/provision.cjs`，是有序数组。要换成自建 broker、调整优先级或增加节点，只改这张表即可，协议和接线不用动；地址必须是 `wss://` 开头的 MQTT over WSS 端点。第一版没有做面板配置项。

## Topic 与信封

topic 两端各自从 `instanceId` 派生，不下发、不重新配对：

- 请求：`dsh/<instanceId>/mqtt/req`
- 响应：`dsh/<instanceId>/mqtt/resp`

请求信封 `{ v:1, id, method, path, headers, body }`，响应信封 `{ v:1, id, status, headers, body, seq, final }`，正文是 base64。HTTP 头原样透传（含鉴权头）。SSE 响应同一 id 多条、seq 递增、末条 `final:true`，body 是本次增量字节。多个手机、多个请求靠 id 区分，互不串。

MQTT 用 QoS 0、clean session，不落盘会话。

## 取舍：凭据经过公共 broker

会话正文本身就是 v2 密文，broker 只能看到密文字节，看不到内容；但 HTTP 头（包括鉴权头）是明文经过 broker 的。这意味着**凭据会经过第三方公共 broker**。这是用户知情接受的取舍，第一版不额外加一层加密。介意这一点的场景应换用自建 broker 或走前面几条线路。

## 限制

- 不新增依赖：WSS 用包里已有的 `ws@8.23.1`（Node v26 的全局 WebSocket 也可兜底），MQTT 报文在 `lib/mqtt/protocol.cjs` 手写。
- 只走现有 `customRoutes` 上报，不动移动 API 契约、不新增端点。
- 没有手机配置口：就绪与否完全由电脑侧运行时决定，不能手动开关。
- 换实例号（`instanceId`）后 topic 会变，下一次连接会按新号订阅/回发；已经连着的这条要等下次重连或重启才切过去。
- 请求头里的逐跳字段（`connection` 等）按契约原样透传，不对上游做额外改写。
