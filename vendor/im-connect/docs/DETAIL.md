# IM 机器人

把微信、企业微信、QQ、飞书、Lark、钉钉、Telegram、Discord、Slack 九个即时通讯渠道接入本机 DeepSeek Harness。手机在对应 IM 里发消息，本机 Agent 处理并回复。

这个 bundle 由移动端插件自带并维护，源码 vendored 自 `@michengai/dsh-im-connect`（Apache-2.0），与原插件相互独立：不同的插件名、不同的状态目录、不同的管理接口前缀。

## 配置

在移动端插件面板的「IM」页完成接入。扫码类渠道（微信、飞书等）用手机扫码；Token 类渠道（Telegram、Discord、Slack）填入机器人凭据。凭据只提交给本机宿主并写入受保护的凭据存储。

## 说明

- 微信走官方 ClawBot/iLink 协议，需要账号已开通机器人功能；仅支持私聊。
- 每条 IM 对话对应一个独立 DSH 会话，默认工作区为 `~/.dsh/dsh-mobile-im`。
- 源码与许可证见本目录。
