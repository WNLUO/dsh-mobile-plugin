// 2026-12-14：三端各只留一个下载入口——安卓走官网下载页（线路在页面里自动探测），
// 苹果走 App Store 地区跳转页，鸿蒙走应用市场邀请测试；GitHub 直链不再出现在面板里。
// 2026-12-11：移除 iOS TestFlight 测试版渠道，苹果组只剩 App Store。
// 2026-12-09：ModelGo 注册入口收在这里，合作面板与顶栏共用一条链接。
// 2026-12-07：安卓下载渠道设在国内平台与 GitHub 两个入口。
// 2026-12-02：撤掉爱发电入口（赞助窗改放微信赞赏码图），删掉不再用的链接常量。
/**
 * 面板里指向站外的固定链接。
 *
 * 每一条都在两处以上出现（引导页底部那一排、配对卡底部那一排），各写一份迟早会只改掉其中一处 ——
 * 「一处点了能下、另一处点了 404」正是这么来的。
 *
 * 2026-12-02：赞助窗的爱发电入口撤掉，原先那个只跳主页的链接常量一并删除。
 */

/**
 * 自建中转那套东西的仓库（中转本体 + 部署说明）。
 *
 * 引导页的「GitHub 仓库」与配对卡底部的「自建网络」指向的是同一个地方：两处都是
 * 「想自己搭一台中转？东西在这儿」。改地址只改这一行。
 */
export const RELAY_REPO_URL = 'https://github.com/WNLUO/dsh-mobile-server'

/**
 * 插件自己的仓库（面板右下角那颗「给个 Star」指向这里）。
 *
 * 与上面那条不是同一个仓库：那条是「中转本体 + 部署说明」，这条是插件与 App 的源码仓库。
 * 求 star 求的是这条 —— 仓库页一打开，右上角那颗 Star 就在原地。
 */
export const PLUGIN_REPO_URL = 'https://github.com/WNLUO/dsh-mobile-plugin'

/**
 * ModelGo 的入口，带这一处的投放标记（utm 里写明来自插件面板的合作卡）。
 *
 * 2026-12-09：合作面板首位那张卡与顶栏那颗入口用的是同一条 —— 分开写两份，换链接时必漏一处，
 * 漏掉的那处就成了不带投放标记的普通首页，前面的合作等于白谈。
 */
export const MODELGO_SIGNUP_URL = 'https://modelgo.ai/?utm_source=dsh-mobile-plugin&utm_medium=sponsorship&utm_content=appcard&campaign_id=dsh-mobile-plugin&ad_group_id=appcard'

/**
 * 鸿蒙下载入口（华为应用市场的邀请测试页）。
 *
 * 唯一消费：下载渠道弹窗里的「HarmonyOS」那条。2026-12-20 从分发平台的固定入口换回这条
 * `invite-test-wap` 老页面：固定入口 302 到 `/apptest/join/…`，那条要先装 AppTest 客户端，
 * 外部用户常停在「看不到应用」；老页面直接显示应用名与版本，点「开始测试」就能装。
 *
 * 换鸿蒙测试版本时同步换 `taskId`；邀请码 30 天有效，到期换 `invitationCode`。官网与 README
 * 用的是同一条地址，改这里要三处一起改。
 */
export const HARMONY_URL = 'https://appgallery.huawei.com/link/invite-test-wap?taskId=228aa1b53fec105702e4755965526891&invitationCode=4ZQHYpe13dG'

/**
 * 安卓的官网下载页（分发平台固定入口之上的那层静态页）。
 *
 * 唯一消费：下载渠道弹窗里的「安卓」那一条。页面自己按访问者网络实测几条线路再给下载按钮，
 * 所以面板只把平台说清楚，不替用户挑线路；直接给分发平台直链会绕过那页的线路选择，
 * 给 GitHub 资产则在 GitHub 不稳的地方点了没反应。
 */
export const ANDROID_DOWNLOAD_PAGE_URL = 'https://ai-hub.wnluo.com/android/'

/** 一个下载渠道：名字 + 一句话说明它是什么，`url` 是直链。 */
export type DownloadChannel = {
  /** 品牌名，原样显示（App Store / HarmonyOS 这类商标不翻）。 */
  name?: string
  /** 描述性名字的字典键；`name` 有值时忽略它。 */
  nameKey?: string
  /** 只写「怎么来的、适合谁」，别写安装步骤——面板不是手册。这一格是字典键。 */
  hintKey: string
  url: string
}

/**
 * 平台用稳定 id，不用翻译过的字。
 *
 * 判据不能建立在文案上：`platform === '安卓'` 这种写法在界面翻成日文之后永远为假
 * （这是 `device-online.ts` 那边踩过的同一个坑，见 App 的 `directChannelKind`）。
 */
export type DownloadPlatform = 'android' | 'apple' | 'harmony'

/**
 * 「下载 APP」弹窗里的三条渠道，按平台分三组。
 *
 * 分组不能省：安卓包装不进 iPhone，鸿蒙也不走前两家的包，先报平台再报来源才不会让人点错。
 * 每个平台只留一条：安卓到官网下载页，苹果到 App Store，鸿蒙到应用市场邀请测试。
 * 2026-12-11 移除 iOS TestFlight；2026-12-14 安卓收起 GitHub 直链那条——三个入口对应用户
 * 实际能装的三种包，GitHub 上的两个资产名只留给老包做更新检查。
 */

export const DOWNLOAD_CHANNELS: { platform: DownloadPlatform; channels: DownloadChannel[] }[] = [
  {
    platform: 'android',
    channels: [
      {
        nameKey: 'panel.links.androidPage',
        hintKey: 'panel.links.autoLine',
        url: ANDROID_DOWNLOAD_PAGE_URL,
      },
    ],
  },
  {
    platform: 'apple',
    channels: [
      {
        name: 'App Store',
        hintKey: 'panel.links.appStore',
        // 走官网的地区跳转入口：不带地区的 apps.apple.com/app/id… 在桌面浏览器会被苹果
        // 转到门店首页（Today 页），海外与国内的门店也不同，交给那一页按访问者地区落。
        url: 'https://ai-hub.wnluo.com/ios',
      },
    ],
  },
  {
    platform: 'harmony',
    channels: [
      {
        name: 'HarmonyOS',
        hintKey: 'panel.links.harmonyBeta',
        // 邀请测试链接，不是公开商店版；当前第一版还在内测。
        url: HARMONY_URL,
      },
    ],
  },
]

/**
 * 2026-12-14：三个平台各一条入口，都不随语言变。
 * 参数保留是为了不改调用方签名。
 */
export function downloadChannels(_language: string): typeof DOWNLOAD_CHANNELS {
  return DOWNLOAD_CHANNELS
}
