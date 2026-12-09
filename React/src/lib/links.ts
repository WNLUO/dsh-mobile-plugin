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
 * 苹果测试版的 TestFlight 邀请链接。
 *
 * 唯一消费：下载渠道弹窗里的「TestFlight」那条。改地址只改这一行。
 */
export const TESTFLIGHT_URL = 'https://testflight.apple.com/join/4fn5PCMD'

/**
 * ModelGo 的入口，带这一处的投放标记（utm 里写明来自插件面板的合作卡）。
 *
 * 2026-12-09：合作面板首位那张卡与顶栏那颗入口用的是同一条 —— 分开写两份，换链接时必漏一处，
 * 漏掉的那处就成了不带投放标记的普通首页，前面的合作等于白谈。
 */
export const MODELGO_SIGNUP_URL = 'https://modelgo.ai/?utm_source=dsh-mobile-plugin&utm_medium=sponsorship&utm_content=appcard&campaign_id=dsh-mobile-plugin&ad_group_id=appcard'

/**
 * 鸿蒙下载入口（分发平台的固定跳转，指向华为应用市场当前正在测试的邀请测试版本）。
 *
 * 唯一消费：下载渠道弹窗里的「HarmonyOS」那条。别换成 AGC 的版本分享链接——那条一个
 * 测试版本一个 taskId，写死就会永远停在旧版本；固定入口每次点开现查在架版本。
 */
export const HARMONY_URL = 'https://app.wnluo.com/api/public/harmony/download-latest'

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
 * 安卓两条渠道（平台高速 + GitHub 官方源）对所有语言一致，同一个全语言包。苹果是 App Store，
 * TestFlight 给「想拿更早 / 更新的构建」的人；鸿蒙目前只有邀请测试这一条。
 */
/**
 * 2026-12-09：安卓下载渠道统一为一份全语言包，不再分流。
 *
 * 两条渠道指向同一份二进制：平台高速入口、GitHub 官方源。GitHub 的两个资产名
 * （ai-hub-android.apk / ai-hub-android-cn.apk）都保留给老用户的更新检查用，
 * 这里只给新下载一个名字即可；安装后可在 App 里选择界面语言。
 */
const ANDROID_CHANNELS: DownloadChannel[] = [
  {
    nameKey: 'panel.links.distPlatform',
    hintKey: 'panel.links.domesticRecommended',
    url: 'https://app.wnluo.com/api/public/apps/14/download-latest',
  },
  {
    name: 'GitHub',
    hintKey: 'panel.links.overseasRecommended',
    url: 'https://github.com/WNLUO/dsh-mobile-plugin/releases/latest/download/ai-hub-android.apk',
  },
]

export const DOWNLOAD_CHANNELS: { platform: DownloadPlatform; channels: DownloadChannel[] }[] = [
  {
    platform: 'android',
    channels: ANDROID_CHANNELS,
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
 * 2026-12-09：安卓两条渠道对所有语言一致；苹果与鸿蒙两组也不随语言变。
 * 参数保留是为了不改调用方签名。
 */
export function downloadChannels(_language: string): typeof DOWNLOAD_CHANNELS {
  return DOWNLOAD_CHANNELS
}
