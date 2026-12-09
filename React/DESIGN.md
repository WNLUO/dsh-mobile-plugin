---
version: alpha
name: DSH Mobile Panel
description: 远程操控 DeepSeek Harness 的控制台面板。深色为先、克制、技术感；用色调分层与发丝分隔线组织信息，不用卡片堆叠。
colors:
  primary: "oklch(1 0 0)"
  primary-foreground: "oklch(0.21 0.034 264.665)"
  secondary: "oklch(0.551 0.027 264.364)"
  tertiary: "oklch(0.765 0.177 163.223)"
  neutral: "oklch(0.13 0.028 261.692)"
  surface: "oklch(0.13 0.028 261.692)"
  surface-muted: "oklch(0.21 0.034 264.665)"
  surface-raised: "oklch(0.278 0.033 256.848)"
  on-surface: "oklch(0.872 0.01 258.338)"
  on-surface-strong: "oklch(0.928 0.006 264.531)"
  on-surface-intense: "oklch(1 0 0)"
  on-surface-muted: "oklch(0.707 0.022 261.325)"
  border: "oklch(0.278 0.033 256.848)"
  border-muted: "oklch(0.21 0.034 264.665)"
  success: "oklch(0.765 0.177 163.223)"
  warning: "oklch(0.75 0.183 55.934)"
  error: "oklch(0.704 0.191 22.216)"
typography:
  display-lg:
    fontFamily: system-ui
    fontSize: 28px
    fontWeight: 500
    lineHeight: 1.25
    letterSpacing: -0.01em
  headline-lg:
    fontFamily: system-ui
    fontSize: 24px
    fontWeight: 500
    lineHeight: 1.3
  headline-md:
    fontFamily: system-ui
    fontSize: 20px
    fontWeight: 500
    lineHeight: 1.35
  title-lg:
    fontFamily: system-ui
    fontSize: 18px
    fontWeight: 500
    lineHeight: 1.4
  title-md:
    fontFamily: system-ui
    fontSize: 16px
    fontWeight: 500
    lineHeight: 1.45
  body-lg:
    fontFamily: system-ui
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.6
  body-md:
    fontFamily: system-ui
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.55
  body-sm:
    fontFamily: system-ui
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
  label-md:
    fontFamily: system-ui
    fontSize: 13px
    fontWeight: 500
    lineHeight: 1.35
  label-sm:
    fontFamily: system-ui
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.35
  caption:
    fontFamily: system-ui
    fontSize: 11px
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: 0.01em
  mono-sm:
    fontFamily: ui-monospace
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.5
rounded:
  none: 0px
  sm: 4px
  md: 8px
  lg: 12px
  xl: 16px
  full: 9999px
spacing:
  base: 8px
  half: 4px
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
  2xl: 48px
  gutter: 16px
  margin: 24px
motion:
  state-change:
    duration: 100ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 250ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 150ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.full}"
    height: 36px
    padding: 0 16px
    typography: "{typography.label-md}"
  button-secondary:
    backgroundColor: "transparent"
    textColor: "{colors.on-surface-strong}"
    rounded: "{rounded.full}"
    height: 32px
    padding: 0 12px
    typography: "{typography.label-md}"
  list-row:
    backgroundColor: "transparent"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.none}"
    padding: 12px 0
    typography: "{typography.body-md}"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface-strong}"
    rounded: "{rounded.md}"
    height: 36px
    padding: 0 12px
    typography: "{typography.body-md}"
  section-title:
    textColor: "{colors.on-surface-intense}"
    typography: "{typography.label-md}"
    padding: 0 0 8px 0
---

## Overview

面板是「远程操控一台电脑上的 DeepSeek Harness」的工具界面：信息密度高、操作少、误触代价大。整体气质是**克制的技术感** —— 深色为底的哑光表面，靠色调层次与发丝分隔线划分区域，而不是把内容装进一层层卡片里。界面里的每一样东西都应当让人先看到状态、再看到动作。

两条来自产品的硬约束决定了这套系统：面板可能被嵌在 DSH 的小窗里，也可能在手机上以很窄的宽度打开；主题跟随宿主（DSH 与系统日夜），所以颜色一律走语义角色，组件里不出现具体色值。

## Colors

颜色沿用宿主 DSH 的主题变量（`--background`、`--primary` 这一组），面板不另立一套品牌色。角色固定如下：

- **Primary（`--primary`）**：界面里唯一的主操作色。深色主题下它是白色、浅色主题下是近黑，因此它只用于**每屏唯一一个**主行动按钮（保存、登录、进入配置），绝不用于装饰。
- **Secondary（`--foreground-muted` / `--border`）**：次级文字、说明、元数据与分隔线。所有「今天怎么样」的读数都落在这个角色上。
- **Tertiary（`--success` / `--warning` / `--error`）**：状态三色，只用于状态点、状态词与错误提示；不作为大面积底色。
- **Neutral / Surface**：`--background` 是页面底，`--background-muted` 是下沉一层（输入框、悬浮态），`--background-strong` 是升起一层（弹窗）。

用法规矩：同一屏内最多出现一个带有主色的实心按钮；状态色只以 1px 圆点或小字出现；分割区域用 `--border-muted` 的发丝线，不用对比很强的边框。

`--foreground-subtle` 的对比度在深色底上只有 4.2:1，达不到 AA，因此**只用于装饰线**，不承载任何可读文字；可读的次级文字一律走 `--foreground-muted`（7.7:1）。

## Typography

字族跟随系统（面板不加载 Web 字体，内嵌窗里省一次请求）：正文与标题都用系统无衬线，机器产物（地址、密钥、端口、版本号）用等宽。

- **标题**：`headline-md`（20/500）用于页面级标题，`title-md`（16/500）用于区块标题。
- **正文**：`body-md`（14/400）是默认阅读层级，`body-sm`（13/400）用于紧凑列表与说明。
- **标签**：`label-md` / `label-sm` 是 500 字重的短标签（字段名、行首标签）。
- **机器数据**：`mono-sm`，配 `tabular-nums`，让端口、耗时、版本号对齐。

**全屏最多两个字重**：400 与 500。不再使用 600/700 —— 需要更重的强调时，用颜色（`on-surface-intense`）而不是字重。

**等宽数字是这一页的签名**：实时上下行速率用 `headline-lg` 的等宽数字直接摆在页面上方，
它是整页唯一「大」的东西；其余信息保持安静。数字配 `tabular-nums`，位数变化时不跳动。

## Layout

固定最大宽度（1200px）居中，窄到一定程度自动收成单列；标签页内的内容按 **8px 节奏**排布，4px 只用于微调（图标与文字之间、标签内边距）。

- 区块之间：24px（`lg`）
- 区块内的行：12px 垂直内边距 + 1px 分隔线
- 页面左右留白：16px（窄屏）/ 24px（宽屏）
- 两栏并排时列间距 24px，窄屏合并为单列

信息按「先状态、后操作」自上而下：状态行、数值行、动作行。长列表在区块内滚动，不把整页撑长。

**不给内容加标题**：一块内容如果靠自身的形态（二维码、曲线、设备名、端口号）就能说清它是什么，
就不要再补一行说明。分块只靠留白、发丝分隔线与列间距表达，标题只在「同一屏里有两个同形区块、
不写标题会混淆」时才出现。

## Elevation & Depth

不做阴影堆叠，改用**色调分层**：页面 `--background`，下沉层 `--background-muted`，升起层 `--background-strong`。层级只由底色与发丝线表达，卡片式浮起一律不用。

唯一的例外是真正的浮层（弹窗、下拉、提示），它们需要脱离页面，才允许一层柔和阴影（`--shadow-elev-2`）。

## Shapes

形状语言是**克制的圆角**：输入框、按钮、分组容器用 `md`（8px），弹窗与下拉用 `lg`（12px），胶囊（状态徽标、开关、标签栏指示条）用 `full`。

同一视图里不混用锐角与圆角：所有矩形元素统一取 `md`，圆形元素统一取 `full`。图标本身不画圆角底框。

## Motion & Micro-interaction

动作短促、只解释状态变化：交互反馈 100ms，浮层进入 250ms（减速曲线），离开 150ms（加速曲线）。不用循环动画，不做纯装饰的运动。

只对 `transform`、`opacity`、颜色做过渡；布局属性（宽高、位置）不参与动画。尊重 `prefers-reduced-motion`。

## Voice & Content Strategy

- **语气**：准确、克制、直给。不用感叹号、不用营销词、不用「值得注意的是」这类过渡。
- **大小写**：中文照常；英文标签与按钮用句式大小写（Sentence case）。
- **术语**：固定用「中转 / 局域网 / 配对 / 宿主 / 旁挂进程 / 服务商」，与手机 App 一份说法；一处概念只有一个词。
- **按钮文案**：动词 + 对象，说清结果（「保存配置」「设为默认」「重新检测」），不用「确定 / 提交 / OK」。
- **空、加载、错误**：空状态说清这里本该有什么、下一步点哪里；错误说清失败的是什么并给一个可执行的下一步；加载只给一行状态词，不铺骨架屏。
- **数字与单位**：数值与单位之间留一个空格（`60 s`、`8 MB`），时间用 `YYYY-MM-DD HH:mm`，相对时间用于「最近连接」。

## Components

- **Buttons** → 主按钮（`button-primary`）每屏最多一个，胶囊外形、36px 高；次级按钮（`button-secondary`）透明底、32px 高，用于行内动作（管理、检测、导入）。
- **Lists** → 行高 12px 内边距 + 1px `--border-muted` 分隔线，最后一行不画线；行首是标签、行尾是值或动作，行内不套容器。
- **Input fields** → 36px 高、`md` 圆角、`--background` 底、1px `--border-muted` 描边；聚焦时描边转 `--ring`。标签在输入框上方一行 `label-sm`。
- **Switches / Badges** → 胶囊（`full`）。徽标只表达状态（可用 / 未配置 / 默认），不带图标。
- **Dialogs** → `lg` 圆角 + 一层 `--shadow-elev-2`，遮罩 `--background` 60% 透明。

## Do's and Don'ts

- Do 每屏只用一个主色实心按钮；其余动作一律次级样式
- Do 用 8px 节奏与发丝分隔线组织信息，让内容直接落在页面上
- Do 保证正文对比度达到 WCAG AA（4.5:1）
- Don't 在同一视图里混用圆角与尖角
- Don't 一屏使用超过两个字重
- Don't 用卡片套卡片的方式分区；需要分组时用留白、分隔线与小标题
- Don't 把状态色当装饰底色使用
