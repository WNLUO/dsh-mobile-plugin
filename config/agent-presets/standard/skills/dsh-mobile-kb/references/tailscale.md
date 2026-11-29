# Tailscale 异地组网连电脑（手填直连地址）

用户自己用 Tailscale 把手机和电脑组到同一个虚拟网里，再让 App 用电脑的 Tailscale 地址连回来。这是第三方组网，不是我们内置的隧道。

> 我们自带的隧道助手（tailcat）底层用的就是 Tailscale 的网络库，但那是我们自己的封装；用户没有自己的 Tailscale 账号也能用内置隧道。**只有当用户明确说「我已经在用/想用我自己的 Tailscale」时才走这篇**，别主动引导用户去装 Tailscale。

## 现状（先说清楚，别让用户以为没做）

Tailscale 的地址不会被 App 当局域网候选自动发现：它的 `100.64.0.0/10` 是运营商级 NAT 共享段，不在局域网候选里，面板的「优先局域网地址」也不生效。所以这条路只有一个入口——**用户把电脑的 Tailscale 地址手填进「直连地址」那一格**，选 `direct` 或 `auto` 才会用到它。用内置隧道能解决的，优先用内置隧道，不必上 Tailscale。

## 先确认够不够得着

我们回反馈时够不着用户的 tailnet，只能指导；AI 跑在用户那台电脑上时，可以在本机自己看 `tailscale status` / 拿到本机 Tailscale 地址，再让用户照着填。

先问两句：手机和电脑是不是都装了 Tailscale、登的同一个账号（同一个 tailnet）？电脑在 Tailscale 后台「设备」里显示的 `100.x` 地址是多少？

## 步骤

1. 手机和电脑各装 Tailscale，登同一个账号，两边都显示在线（同一 tailnet）。
2. 在电脑上取它的 Tailscale 地址：`100.x.x.x`（有 MagicDNS 的话也可以用它给的机器名，但 App 侧更稳的是直接填这个 `100.x` 地址）。
3. App 里把这条地址填进「直连地址 / 手填地址」那一格，端口一般不用带；如果面板把地址末尾补了 `:18787`、`填域名变成带端口`，见 `references/address-appended-port.md`。
4. 选路用 `auto` 或 `direct`，别指望局域网自动发现——Tailscale 那条不会被当 LAN 候选。
5. 终判在手机：手机 Tailscale 保持开着，断 Wi-Fi 走流量，连一次看能不能进。电脑侧 `tailscale ping` 通只算自查，不算手机侧结论。

## 连不上先按这个顺序查

- 手机 Tailscale 是不是同一个账号、是不是开着（有些人切走别的 VPN 就把它关了）。
- 电脑 Tailscale 是不是在线、`100.x` 地址有没有变（重装/换设备会变）。
- App 那一格填的是不是电脑的 Tailscale 地址本身，而不是把别的东西拼上去。
- 选路模式是不是 `direct`/`auto`；填了地址但模式是 `lan` 就永远用不上这一格。

## 国内海外不一样，别拿一台当通用

- Tailscale 的协调服务器和 DERP 中继主要在海外。国内网络下可能连不上协调服务、或走 DERP 中继很慢甚至不通，需要自建 headscale / DERP，或改用国内线路（ZeroNews、节点小宝等，见 `references/zeronews.md`、`references/jdxb.md`）。
- 手机开着 Tailscale 的 VPN 时，通常不能同时开别的 VPN / 代理，二选一。
- `100.64/10` 只在用户自己的 tailnet 内可达，不是公网地址，换一台没进这个网的手机会连不上。

## 边界

只读、只指导：不替用户装 Tailscale、不碰他的 Tailscale 账号和后台。涉及改电脑配置、装软件在用户机器上做，我们回反馈时只给步骤。终判永远留手机断 Wi-Fi 走流量那一路。
