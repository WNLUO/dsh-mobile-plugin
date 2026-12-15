'use strict';

/**
 * 2026-12-15：一键搭建第六步的实时可用地域查询。
 *
 * 地域的库存每时每刻都可能变（缺货），不能写死候选列表。这里用本机已配置好的阿里云 CLI
 * profile（网页凭证口写入的 opc-test）查一份候选地域里该规格的库存，只回有货的地域给页面。
 * 候选地域是固定的一小份常用列表，逐地域查库存并限制并发，避免把阿里云打限流。
 *
 * 只经固定参数调 `aliyun ecs DescribeAvailableResource`，不接受页面传来的任意命令或参数；
 * 宿主层匿名 + localOnly，和同机 agent 的其它口同一档。
 * 2026-12-15：库存查询失败不再吞成没货——鉴权/查询失败回 ok:false 并给出可读错误。
 * 2026-12-15：复用 update-install 的 resolveExecutable 解析 aliyun 绝对路径，GUI/Dock 拉起继承不到终端 PATH 时也能查到地域与价格；预检缺失提示补平台安装指引。
 */

import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { resolveExecutable, toolSearchDirs } = require('../update-install.cjs');
// PATH 里的优先：用户显式配的、测试前置的假 CLI 都排在固定备选目录之前；
// 固定目录仍保留，供 GUI/Dock 拉起继承不到终端 PATH 时兜底。
const PATH_DIRS = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
const ALIYUN_BIN = resolveExecutable('aliyun', [...PATH_DIRS, ...toolSearchDirs()]) || 'aliyun';

const PROFILE = 'opc-test';
const INSTANCE_TYPE = 'ecs.t6-c4m1.large';
const CONCURRENCY = 3;
const TIMEOUT_MS = 8000;

/** 鉴权类错误的特征：凭证无效 / 签名不匹配 / 没授权；命中就提示用户回去修 AccessKey。 */
const AUTH_FAILURE = /Forbidden|InvalidAccessKeyId|SignatureDoesNotMatch|Unauthorized|no\s*permission|\bRAM\b/i;

/** 候选地域：国内常用 + 海外三个。最终以实时库存为准，缺货的不返回。 */
const CANDIDATES = [
  { id: 'cn-chengdu', name: '成都', scope: 'cn', note: '示例价 5 年 168 元，每月 20G 流量' },
  { id: 'cn-hangzhou', name: '杭州', scope: 'cn', note: '华东地区常用' },
  { id: 'cn-beijing', name: '北京', scope: 'cn', note: '华北地区常用' },
  { id: 'cn-shanghai', name: '上海', scope: 'cn', note: '华东地区常用' },
  { id: 'cn-hongkong', name: '中国香港', scope: 'oversea', note: '离大陆近，电信线路通常较好' },
  { id: 'ap-southeast-1', name: '新加坡', scope: 'oversea', note: '流量便宜，移动/联通有时更稳' },
  { id: 'ap-northeast-1', name: '日本东京', scope: 'oversea', note: '移动/联通有时更稳' },
];

/**
 * 查一个地域某计费方式的库存，返回 { stock, failure }。
 * failure 为 null 才是查成功（stock 可能是 false，即真没货）；auth / query 表示查失败。
 */
function stockOf(regionId, chargeType) {
  return new Promise((resolve) => {
    execFile(ALIYUN_BIN, [
      'ecs', 'DescribeAvailableResource',
      '--RegionId', regionId,
      '--DestinationResource', 'InstanceType',
      '--InstanceType', INSTANCE_TYPE,
      '--InstanceChargeType', chargeType,
      '--profile', PROFILE,
    ], { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        resolve({ stock: false, failure: AUTH_FAILURE.test(String(stderr || '')) ? 'auth' : 'query' });
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        const zones = parsed?.AvailableZones?.AvailableZone || [];
        const stock = zones.some((zone) => {
          const resources = zone?.AvailableResources?.AvailableResource || [];
          return resources.some((resource) => {
            const supported = resource?.SupportedResources?.SupportedResource || [];
            return supported.some((item) => item.StatusCategory === 'WithStock' && item.Status === 'Available');
          });
        });
        resolve({ stock, failure: null });
      } catch {
        resolve({ stock: false, failure: 'query' });
      }
    });
  });
}

async function mapLimited(items, limit, worker) {
  const result = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next++;
      result[index] = await worker(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return result;
}

/** 查一个地域某计费方式某时长的目录价，失败回 null，不让单个地域拖垮整页。 */
function priceOf(regionId, unit, period) {
  return new Promise((resolve) => {
    execFile(ALIYUN_BIN, [
      'ecs', 'DescribePrice',
      '--RegionId', regionId,
      '--InstanceType', INSTANCE_TYPE,
      '--SystemDisk.Category', 'cloud_essd',
      '--SystemDisk.PerformanceLevel', 'PL0',
      '--SystemDisk.Size', '1',
      '--PriceUnit', unit,
      '--Period', String(period),
      '--profile', PROFILE,
    ], { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        const price = JSON.parse(stdout)?.PriceInfo?.Price;
        resolve(price && typeof price.TradePrice === 'number' ? price.TradePrice : null);
      } catch {
        resolve(null);
      }
    });
  });
}

const TERM_QUERIES = [
  { id: '1m', unit: 'Month', period: 1 },
  { id: '1y', unit: 'Year', period: 1 },
  { id: '2y', unit: 'Year', period: 2 },
  { id: '3y', unit: 'Year', period: 3 },
  { id: '5y', unit: 'Year', period: 5 },
];

/** 一个地域的完整价格：五档包年包月 + 按量小时价。 */
async function pricesOf(regionId) {
  const [terms, hourly] = await Promise.all([
    mapLimited(TERM_QUERIES, CONCURRENCY, (q) => priceOf(regionId, q.unit, q.period)),
    priceOf(regionId, 'Hour', 1),
  ]);
  const termPrices = {};
  TERM_QUERIES.forEach((q, index) => { if (terms[index] !== null) termPrices[q.id] = terms[index]; });
  return { terms: termPrices, hourly };
}

/**
 * GET 全部套餐数据：一次把国内/海外 × 包年包月/按量 的可用地域与真实价格查好。
 * 页面进入第六步拉一次，之后切换只做前端筛选，不再重查、也不写死价格。
 */
function registerAgentSetupRegionsRoutes({ registerRoute, localOnly, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-regions',
    auth: 'anonymous',
    handler: localOnly('GET', async (_req, res) => {
      try {
        execFileSync(ALIYUN_BIN, ['version'], { timeout: 8000, stdio: 'ignore' });
      } catch {
        const hint = process.platform === 'win32'
          ? 'Windows 可从阿里云官网下载 aliyun-cli-windows-latest-amd64.zip，把 aliyun.exe 放进 PATH 目录'
          : 'macOS 可运行 brew install aliyun-cli，或执行 /bin/bash -c "$(curl -fsSL https://aliyuncli.alicdn.com/install.sh)"';
        sendJson(res, 200, {
          ok: false,
          error: `本机未安装阿里云 CLI，查不到地域和价格。${hint}；装好后点「重试查询」`,
          cn: { PrePaid: [], PostPaid: [] }, oversea: { PrePaid: [], PostPaid: [] },
        });
        return;
      }
      const [prepaidStock, postpaidStock] = await Promise.all([
        mapLimited(CANDIDATES, CONCURRENCY, (item) => stockOf(item.id, 'PrePaid')),
        mapLimited(CANDIDATES, CONCURRENCY, (item) => stockOf(item.id, 'PostPaid')),
      ]);
      const attempts = CANDIDATES.map((item, index) => ({
        region: { ...item, index },
        index,
        prepaid: prepaidStock[index],
        postpaid: postpaidStock[index],
      }));
      // 任何一个地域查成功就按原逻辑返回有货的；个别地域失败不拖垮整页。
      if (!attempts.some((entry) => entry.prepaid.failure === null || entry.postpaid.failure === null)) {
        const allAuth = attempts.every((entry) => entry.prepaid.failure === 'auth' && entry.postpaid.failure === 'auth');
        sendJson(res, 200, {
          ok: false,
          error: allAuth
            ? '阿里云凭证无效或没有查库存的权限，请回第 4 步检查 AccessKey 和授权'
            : '查询阿里云地域库存失败（网络异常或阿里云 CLI 报错），请稍后点「重试查询」',
          cn: { PrePaid: [], PostPaid: [] }, oversea: { PrePaid: [], PostPaid: [] },
        });
        return;
      }
      const withStock = attempts.filter((entry) => entry.prepaid.stock || entry.postpaid.stock);
      const priced = await mapLimited(withStock, CONCURRENCY, async (entry) => ({
        region: { ...entry.region, prices: await pricesOf(entry.region.id) }, index: entry.index,
      }));
      const group = (scope) => ({
        PrePaid: priced.filter((entry) => entry.region.scope === scope && prepaidStock[entry.index].stock).map((entry) => entry.region),
        PostPaid: priced.filter((entry) => entry.region.scope === scope && postpaidStock[entry.index].stock).map((entry) => entry.region),
      });
      sendJson(res, 200, {
        ok: true,
        cn: group('cn'),
        oversea: group('oversea'),
        checkedAt: Date.now(),
      });
    }),
  });
}

export { registerAgentSetupRegionsRoutes, CANDIDATES };
