#!/usr/bin/env node
/**
 * 查询移动端插件 NPM 包近一个月的下载总量。
 *
 * 数据走 npm 官方统计接口 api.npmjs.org，last-month 是滚动 30 天窗口。
 * npm 入库有延迟，窗口截止日不是当天；接口会返回起止日期，输出按它显示的为准。
 *
 * 用法：
 *   node dsh-mobile-plugin/scripts/npm-downloads.mjs
 *
 * 只发一个只读 GET，不带凭证、不写文件、不依赖第三方包。
 */
const PACKAGE = 'dsh-mobile-plugin'
const ENDPOINT = `https://api.npmjs.org/downloads/point/last-month/${PACKAGE}`

async function main() {
  const response = await fetch(ENDPOINT, { signal: AbortSignal.timeout(20000) })
  if (!response.ok) {
    throw new Error(`npm 下载接口返回 HTTP ${response.status}`)
  }
  const data = await response.json()
  if (typeof data?.downloads !== 'number') {
    throw new Error('npm 接口没返回下载数，可能包名不对或接口暂时不可用')
  }
  console.log(`移动端插件 NPM 包 ${PACKAGE} 近一个月下载总量：${data.downloads.toLocaleString('en-US')} 次`)
  console.log(`统计区间：${data.start} 至 ${data.end}（npm 入库有延迟，以接口返回为准）`)
}

main().catch((error) => {
  console.error(`查询失败：${error.message}`)
  process.exitCode = 1
})
