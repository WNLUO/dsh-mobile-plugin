// 2026-12-10：语音服务商的真 logo——9 家品牌图收进 assets/voice，宿主与端侧两个非品牌项手画。
/**
 * 语音服务商的图标。
 *
 * 品牌 logo 一律用官方标志，收在 `assets/voice/`：
 *  - 国内：阿里云 / 腾讯云 / 火山引擎 / 讯飞开放平台（阿里云与腾讯云来自 @lobehub/icons
 *    的静态 SVG，讯飞、火山同源；Deepgram 来自 Simple Icons，CC0）；
 *  - 国际：OpenAI / AssemblyAI / Azure / Deepgram / Speechmatics（Speechmatics 用官网的
 *    方形触屏图标，它的 SVG 是横排字标，塞进方形格子里会被压成一条）。
 * 这些标都按 `currentColor` 着色（PNG 那张除外），日夜间跟着主题走，不需要另备份深色图。
 *
 * 宿主语音识别与本机离线识别没有品牌方，手画两个图标：前者是电脑 + 声波，后者是手机 +
 * 声波，与面板里其它手画图标的描边风格一致。
 *
 * 商标归各自所有者，这里只用于标识「这一项是哪家服务」，不代表合作或背书。
 */
import assemblyaiSvg from '../assets/voice/assemblyai.svg?raw'
import aliyunSvg from '../assets/voice/aliyun.svg?raw'
import azureSvg from '../assets/voice/azure.svg?raw'
import deepgramSvg from '../assets/voice/deepgram.svg?raw'
import openaiSvg from '../assets/voice/openai.svg?raw'
import speechmaticsPng from '../assets/voice/speechmatics.png'
import tencentSvg from '../assets/voice/tencent.svg?raw'
import volcSvg from '../assets/voice/volc.svg?raw'
import xfyunSvg from '../assets/voice/xfyun.svg?raw'

/** 走内联 SVG 的几家：字符串直接塞进 span，`currentColor` 才吃得到主题色。 */
const SVG_LOGOS: Record<string, string> = {
  aliyun: aliyunSvg,
  tencent: tencentSvg,
  volc: volcSvg,
  xfyun: xfyunSvg,
  openai: openaiSvg,
  assemblyai: assemblyaiSvg,
  azure: azureSvg,
  deepgram: deepgramSvg,
}

/** 宿主：电脑 + 声波。 */
function HostMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="4" width="19" height="12" rx="2" />
      <path d="M8 20h8M12 16v4M7 10.5v1M10 8.5v5M13 9.5v3M16 10v2" />
    </svg>
  )
}

/** 端侧：手机 + 声波。 */
function OnDeviceMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="6.5" y="2.5" width="11" height="19" rx="2.5" />
      <path d="M10 7v4M12 6v6M14 7.5v3" />
    </svg>
  )
}

/**
 * 一家的图标。认不出的 id 退回写「声」字的圆牌，至少不会留空。
 *
 * `id` 用服务商的稳定 id（`VoiceProvider.id`），不用名字：名字要跟着语言翻。
 */
export function ProviderLogo({ id, name }: { id: string; name: string }) {
  if (id === 'host') return <HostMark />
  if (id === 'ondevice') return <OnDeviceMark />
  if (id === 'speechmatics') return <img src={speechmaticsPng} alt="" className="size-6 rounded-sm" />
  const svg = SVG_LOGOS[id]
  if (svg) {
    return <span className="block size-6 [&_svg]:size-full" dangerouslySetInnerHTML={{ __html: svg }} />
  }
  return (
    <span className="flex size-6 items-center justify-center rounded text-[13px] font-semibold" aria-hidden="true">
      {Array.from(name)[0] ?? '?'}
    </span>
  )
}
