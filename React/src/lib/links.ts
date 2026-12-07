// 2026-12-07：安卓渠道按界面语言给——中文给国内版 + GitHub 中文版，非中文只给 GitHub 全语言版。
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
 * 苹果测试版的 TestFlight 邀请链接。
 *
 * 唯一消费：下载渠道弹窗里的「TestFlight」那条。改地址只改这一行。
 */
export const TESTFLIGHT_URL = 'https://testflight.apple.com/join/4fn5PCMD'

/**
 * 鸿蒙内测邀请链接（华为应用市场邀请测试）。
 *
 * 唯一消费：下载渠道弹窗里的「HarmonyOS」那条。当前是邀请测试，不是公开商店版；
 * 换链接只改这一行。
 */
export const HARMONY_URL = 'https://appgallery.huawei.com/link/invite-test-wap?taskId=371936300fc7185be83bf080ea61686e&invitationCode=2WDC2a4eFG5'

/** 一个下载渠道：名字 + 一句话说明它是什么，`url` 是直链。 */
export type DownloadChannel = {
  /** 品牌名，原样显示（GitHub / App Store / TestFlight 这类商标不翻）。 */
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
 * 「下载 APP」弹窗里的五条渠道，按平台分三组。
 *
 * 分组不能省：安卓包装不进 iPhone，鸿蒙也不走前两家的包，先报平台再报来源才不会让人点错。
 * 安卓两条按界面语言二选一 `downloadChannels()`：中文给国内版 + GitHub 中文版（港澳台备用），
 * 非中文只给 GitHub 全语言版、国内渠道根本不出现。苹果是 App Store，
 * TestFlight 给「想拿更早 / 更新的构建」的人；鸿蒙目前只有邀请测试这一条。
 */
/** 中文界面看到的安卓渠道：国内免费版 + GitHub 上同一份中文版（港澳台访问国内不方便时用）。 */
const ANDROID_ZH_CHANNELS: DownloadChannel[] = [
  {
    nameKey: 'panel.links.distPlatform',
    hintKey: 'panel.links.domesticRecommended',
    url: 'https://app.wnluo.com/api/public/apps/14/download-latest',
  },
  {
    name: 'GitHub',
    hintKey: 'panel.links.overseasRecommended',
    url: 'https://github.com/WNLUO/dsh-mobile-plugin/releases/latest/download/ai-hub-android-cn.apk',
  },
]

/** 非中文界面只露 GitHub 全语言版；国内渠道不出现。 */
const ANDROID_GLOBAL_CHANNELS: DownloadChannel[] = [
  {
    name: 'GitHub',
    hintKey: 'panel.links.overseasRecommended',
    url: 'https://github.com/WNLUO/dsh-mobile-plugin/releases/latest/download/ai-hub-android.apk',
  },
]

export const DOWNLOAD_CHANNELS: { platform: DownloadPlatform; channels: DownloadChannel[] }[] = [
  {
    platform: 'android',
    channels: ANDROID_ZH_CHANNELS,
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
      {
        name: 'TestFlight',
        hintKey: 'panel.links.testFlight',
        url: TESTFLIGHT_URL,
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
 * 按界面语言决定安卓露哪几条：简繁中文给国内版 + GitHub 中文版，其余语言只给 GitHub 全语言版。
 * 苹果与鸿蒙两组不受语言影响，原样返回；这里不按 IP 或地区猜，语言就是用户看得见的选择。
 */
export function downloadChannels(language: string): typeof DOWNLOAD_CHANNELS {
  const chinese = language === 'zh-Hans' || language === 'zh-Hant'
  return DOWNLOAD_CHANNELS.map((group) =>
    group.platform === 'android'
      ? { ...group, channels: chinese ? ANDROID_ZH_CHANNELS : ANDROID_GLOBAL_CHANNELS }
      : group,
  )
}
