// 2026-12-10：面板主页加四个标签（控制台 / 网络配置 / 信息管理 / 赞助合作），十一门语言逐键对齐。
/**
 * 控制台主页标签栏与信息管理页文案。
 *
 * 键的写法沿用 `panel.<区域>.<名字>`，扁平带点；守卫 `test/panel-i18n.test.cjs` 钉着
 * 每门语言键集对齐、占位符一致、不许空串，外语文案不许照抄中文。
 */
import type { PanelMessages } from './shell.ts'

export const TABS: PanelMessages = {
  'zh-Hans': {
    'panel.tabs.console': '控制台',
    'panel.tabs.network': '网络配置',
    'panel.tabs.partner': '赞助合作',
  },
  'zh-Hant': {
    'panel.tabs.console': '控制台',
    'panel.tabs.network': '網路設定',
    'panel.tabs.partner': '贊助合作',
  },
  en: {
    'panel.tabs.console': 'Console',
    'panel.tabs.network': 'Network',
    'panel.tabs.partner': 'Sponsors',
  },
  ja: {
    'panel.tabs.console': 'コンソール',
    'panel.tabs.network': 'ネットワーク設定',
    'panel.tabs.partner': 'スポンサー',
  },
  ko: {
    'panel.tabs.console': '콘솔',
    'panel.tabs.network': '네트워크 설정',
    'panel.tabs.partner': '후원',
  },
  de: {
    'panel.tabs.console': 'Konsole',
    'panel.tabs.network': 'Netzwerk',
    'panel.tabs.partner': 'Sponsoren',
  },
  es: {
    'panel.tabs.console': 'Consola',
    'panel.tabs.network': 'Red',
    'panel.tabs.partner': 'Patrocinadores',
  },
  fr: {
    'panel.tabs.console': 'Console',
    'panel.tabs.network': 'Réseau',
    'panel.tabs.partner': 'Sponsors',
  },
  pt: {
    'panel.tabs.console': 'Console',
    'panel.tabs.network': 'Rede',
    'panel.tabs.partner': 'Patrocinadores',
  },
  ru: {
    'panel.tabs.console': 'Консоль',
    'panel.tabs.network': 'Сеть',
    'panel.tabs.partner': 'Спонсоры',
  },
  tr: {
    'panel.tabs.console': 'Konsol',
    'panel.tabs.network': 'Ağ',
    'panel.tabs.partner': 'Sponsorlar',
  },
}
