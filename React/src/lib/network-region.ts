// 2026-11-28：地区默认口径合成一处——按界面语言，读不到语言才按时区兜底。
// 2026-11-27：国内服务商只留 ZeroNews，节点小宝与 FRP 的入口收掉（宿主能力保留）。
// 网络线路的地址与互相跳转：网络配置主内容铺在首页，只有地区页 #network/cn|global 与
// 地区下面每家服务商各占一页（#network/cn/zeronews 之类）。
/**
 * 线路拆成两层（2026-11-23 用户要求）：地区页管「按地区选服务商」；地区页里再按服务商分页 ——
 * 后面加服务商只要往对应地区里加一页，既不会把首页撑长，也不用把别人家的配置摆在自家页面上。
 * 网络配置本身（中转 / 直连 / 局域网与 IPv6 / FRP）不再单独成页，直接铺在首页。
 *
 * 页面状态放在地址栏 hash 里，刷新、前进后退都还停在同一页 —— 不引路由库（面板产物是
 * 单文件，多一层依赖只为几个地址不值）。
 */
export type NetworkRegion = 'cn' | 'global'

/** 只认中国大陆与港澳的时区，别的都当海外；仅在没有界面语言时兜底用。 */
const CN_TIMEZONES = /^Asia\/(Shanghai|Chongqing|Harbin|Urumqi|Kashgar|Hong_Kong|Macau)$/

/**
 * 没手动选过地区时的默认值：中文界面给国内，其余语言给国际。
 * 语言实在读不到才看系统时区 —— 引导页与主页共用这一处口径，别一边按语言一边按时区。
 */
export function defaultRegionOf(language: string, timeZone?: string): NetworkRegion {
  if (language === 'zh-Hans' || language === 'zh-Hant') return 'cn'
  if (language) return 'global'
  try {
    const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
    return CN_TIMEZONES.test(zone) ? 'cn' : 'global'
  } catch {
    return 'global'
  }
}

/** 地区下的服务商。国内现在只有 ZeroNews，国际目前只有 Cloudflare。 */
export type NetworkProvider = 'zeronews' | 'cloudflare'

/**
 * 面板当前停在哪一页。
 *
 * `voice` 是「语音输入」这一页：它不属于网络配置那一组（`isNetworkPage` 只用于网络那几页的
 * 判断，这一页自己按不在这条线上处理），但一样靠地址栏 hash 记住，刷新与前进后退都留在原页。
 */
export type NetworkPage = 'home' | NetworkRegion | ProviderPage | 'voice'

/** 服务商页的页面标识（地区/服务商）。写得实一点，别让类型放开到「国内 + Cloudflare」这种不存在的组合。 */
export type ProviderPage = 'cn/zeronews' | 'global/cloudflare'

/** 每家服务商属于哪个地区、页面标题用哪个键。 */
export const PROVIDERS: Record<NetworkProvider, { region: NetworkRegion }> = {
  zeronews: { region: 'cn' },
  cloudflare: { region: 'global' },
}

/** 页面 → 地址栏 hash 里的路径（不含 `#`，首页是空串）。 */
const PAGE_PATHS: Record<Exclude<NetworkPage, 'home'>, string> = {
  cn: 'network/cn',
  global: 'network/global',
  'cn/zeronews': 'network/cn/zeronews',
  'global/cloudflare': 'network/global/cloudflare',
  voice: 'voice',
}

const PATH_PAGES = new Map(Object.entries(PAGE_PATHS).map(([page, path]) => [path, page as NetworkPage]))

/** 地址栏 hash → 页面；认不出的 hash 一律回首页。 */
export function pageFromHash(hash: string): NetworkPage {
  const path = hash.replace(/^#/, '').replace(/\/+$/, '')
  if (!path) return 'home'
  return PATH_PAGES.get(path) ?? 'home'
}

/** 页面 → 地址栏 hash（首页是空串）。 */
export function hashOfPage(page: NetworkPage): string {
  return page === 'home' ? '' : PAGE_PATHS[page]
}

/** 这一页是不是网络配置那一组（主配置页、地区页、服务商页都算）。 */
export function isNetworkPage(page: NetworkPage): boolean {
  return page !== 'home' && page !== 'voice'
}

/** 服务商页 → 它所属的地区页（「返回」回这一层，不是直接回主配置页）。 */
export function regionOfPage(page: NetworkPage): NetworkRegion | null {
  if (page === 'cn' || page === 'global') return page
  if (page.includes('/')) return page.split('/')[0] as NetworkRegion
  return null
}

/** 服务商页 → 服务商；其它页回 null。 */
export function providerOfPage(page: NetworkPage): NetworkProvider | null {
  if (!page.includes('/')) return null
  return page.split('/')[1] as NetworkProvider
}

/** 某地区下的服务商（按展示顺序）。 */
export function providersOfRegion(region: NetworkRegion): NetworkProvider[] {
  return (Object.entries(PROVIDERS) as [NetworkProvider, { region: NetworkRegion }][])
    .filter(([, value]) => value.region === region)
    .map(([provider]) => provider)
}
