// 2026-12-29：反馈 8345:24550 —— 抢占式回收即释放的页面/教程警告守卫，同时钉住 spotArgs 不带中断行为参数。
// 2026-12-25：按量档改为抢占式实例后的回归守卫：库存、小时价与建机都要按 SpotAsPriceGo 查/开，包年包月不受影响。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function fakeAliyun() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-spot-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-spot-bin-'));
  const calls = path.join(home, 'aliyun-calls.log');
  const fakeCli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${calls}"`,
    'case "$1 $2" in',
    '  "version ")',
    '    exit 0',
    '    ;;',
    '  "configure list")',
    "    printf 'Profile    | Credential | Valid   | Region | Language\\n'",
    "    printf 'opc-test   | AK         | Valid   |        | en\\n'",
    '    exit 0',
    '    ;;',
    '  "BssOpenApi QueryAccountBalance")',
    "    printf '{\"Data\":{\"AvailableAmount\":\"200.00\"}}\\n'",
    '    exit 0',
    '    ;;',
    '  "ecs DescribeAvailableResource")',
    '    printf \'{"AvailableZones":{"AvailableZone":[{"AvailableResources":{"AvailableResource":[{"SupportedResources":{"SupportedResource":[{"StatusCategory":"WithStock","Status":"Available"}]}}]}}]}}\\n\'',
    '    exit 0',
    '    ;;',
    '  "ecs DescribePrice")',
    '    printf \'{"PriceInfo":{"Price":{"TradePrice":0.1234}}}\\n\'',
    '    exit 0',
    '    ;;',
    'esac',
    "printf '{}\\n'",
    '',
  ].join('\n');
  const fakePath = path.join(bin, 'aliyun');
  fs.writeFileSync(fakePath, fakeCli);
  fs.chmodSync(fakePath, 0o755);

  const oldHome = process.env.DSH_HOME;
  const oldPath = process.env.PATH;
  process.env.DSH_HOME = home;
  process.env.PATH = `${bin}${path.delimiter}${oldPath || ''}`;
  return {
    calls,
    setupFile: path.join(home, 'mobile-setup-state.json'),
    deployFile: path.join(home, 'mobile-deploy-state.json'),
    restore() {
      if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
      process.env.PATH = oldPath;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(bin, { recursive: true, force: true });
    },
  };
}

function writeStates(env, billing) {
  fs.writeFileSync(env.setupFile, JSON.stringify({
    step: 8, billing, region: 'cn-chengdu', updatedAt: Date.now(),
  }));
  fs.writeFileSync(env.deployFile, JSON.stringify({
    status: 'idle', step: 0, generation: 0, error: '', notice: '', updatedAt: Date.now(),
    steps: ['precheck', 'image', 'instance', 'network', 'frps', 'writeback']
      .map((id) => ({ id, label: id, status: 'pending' })),
  }));
}

function linesOf(env) {
  return fs.readFileSync(env.calls, 'utf8').split('\n').filter(Boolean);
}

test('地域目录按抢占式查库存与小时价，包年包月仍按原价查', async () => {
  const env = fakeAliyun();
  try {
    const { queryRegions } = await import('../lib/agent/setup-regions.js');
    const result = await queryRegions();
    const lines = linesOf(env);

    assert.equal(result.ok, true);
    const stock = (charge) => lines.filter((line) => line.includes('ecs DescribeAvailableResource')
      && line.includes(`--InstanceChargeType ${charge}`));
    assert.ok(stock('PostPaid').length, '要查抢占式库存');
    assert.ok(stock('PostPaid').every((line) => line.includes('--SpotStrategy SpotAsPriceGo')
      && line.includes('--SpotDuration 1')), '抢占式库存要带出价策略和 1 小时保留时长');
    assert.ok(stock('PrePaid').length, '仍要查包年包月库存');
    assert.ok(stock('PrePaid').every((line) => !line.includes('--SpotStrategy')), '包年包月不能带抢占参数');

    const hourly = lines.filter((line) => line.includes('ecs DescribePrice') && line.includes('--PriceUnit Hour'));
    assert.ok(hourly.length, '要查抢占式小时价');
    assert.ok(hourly.every((line) => line.includes('--SpotStrategy SpotAsPriceGo')
      && line.includes('--SpotDuration 1')), '抢占式小时价要按抢占价查');
    const terms = lines.filter((line) => line.includes('ecs DescribePrice') && !line.includes('--PriceUnit Hour'));
    assert.ok(terms.length && terms.every((line) => !line.includes('--SpotStrategy')), '包年包月价不带抢占参数');
    assert.equal(result.cn.PostPaid[0].prices.hourly, 0.1234);
  } finally {
    env.restore();
  }
});

test('部署预检按抢占式查库存，建机命令也走抢占式；包年包月不变', async () => {
  const env = fakeAliyun();
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js'), 'utf8');
  try {
    const deploy = await import('../lib/agent/setup-deploy.js');
    writeStates(env, 'payg');
    await deploy.runNext();
    const spotStock = linesOf(env).filter((line) => line.includes('ecs DescribeAvailableResource'));
    assert.ok(spotStock.length, '预检要查库存');
    assert.ok(spotStock.every((line) => line.includes('--InstanceChargeType PostPaid')
      && line.includes('--SpotStrategy SpotAsPriceGo')
      && line.includes('--SpotDuration 1')), '抢占式预检查的是抢占式库存');
    assert.match(source, /function spotArgs\(\) \{ return chargeType\(\) === 'PostPaid' \? \['--SpotStrategy', 'SpotAsPriceGo', '--SpotDuration', '1'\] : \[\]; \}/,
      '抢占参数只作用于按量档，包年包月返回空');
    const runInstances = source.slice(source.indexOf('async function stepInstance'));
    assert.match(runInstances, /'--InstanceChargeType', orderChargeType,\s*\n\s*\.\.\.spotArgs\(\),/,
      'RunInstances 必须带抢占参数，不能只把页面文案改成抢占式');
    assert.match(source, /抢占式实例要求账户可用余额不低于 100 元/, '余额不足文案要按抢占式口径');
  } finally {
    env.restore();
  }
});

test('包年包月预检不查余额、不带抢占参数', async () => {
  const env = fakeAliyun();
  try {
    const deploy = await import('../lib/agent/setup-deploy.js');
    writeStates(env, 'five-years');
    await deploy.runNext();
    const lines = linesOf(env);
    assert.doesNotMatch(lines.join('\n'), /BssOpenApi QueryAccountBalance/, '包年包月不该查按量余额');
    const stock = lines.filter((line) => line.includes('ecs DescribeAvailableResource'));
    assert.ok(stock.length && stock.every((line) => line.includes('--InstanceChargeType PrePaid')
      && !line.includes('--SpotStrategy')), '包年包月库存仍按 PrePaid 查');
  } finally {
    env.restore();
  }
});

test('抢占式回收即释放的警告写进页面与教程，spotArgs 仍保持默认中断模式', () => {
  const root = path.join(__dirname, '..');
  const pluginPage = fs.readFileSync(path.join(root, 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  const guide = fs.readFileSync(path.join(root, 'config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md'), 'utf8');
  const deploy = fs.readFileSync(path.join(root, 'lib', 'agent', 'setup-deploy.js'), 'utf8');
  const regions = fs.readFileSync(path.join(root, 'lib', 'agent', 'setup-regions.js'), 'utf8');
  const pages = [['插件页面', pluginPage], ['教程', guide]];
  // 桌面页与插件不在同一个仓库：公开仓单独检出时跳过，根仓里必须一起受守卫。
  const desktopPage = path.join(root, '..', 'dsh-desktop', 'src', 'panel', 'components', 'AISetupPage.tsx');
  if (fs.existsSync(desktopPage)) pages.push(['桌面页面', fs.readFileSync(desktopPage, 'utf8')]);
  for (const [label, text] of pages) {
    assert.ok(text.includes('回收后实例和系统盘数据会被释放、无法找回'), `${label}要写清回收即释放实例和系统盘数据`);
    assert.match(text, /抢占式[\s\S]{0,120}?(?:可能|被|随时)[^\n]{0,30}回收/, `${label}要提醒抢占式可能被回收`);
    assert.match(text, /包年包月/, `${label}要给出避免丢失风险的包年包月选项`);
  }
  assert.match(deploy, /function spotArgs\(\) \{ return chargeType\(\) === 'PostPaid' \? \['--SpotStrategy', 'SpotAsPriceGo', '--SpotDuration', '1'\] : \[\]; \}/,
    '拍板保持默认回收即释放，spotArgs 必须原样保留');
  assert.doesNotMatch(deploy, /SpotInterruptionBehavior/, '不新增中断行为参数');
  assert.doesNotMatch(regions, /SpotInterruptionBehavior/, '库存与建机口径都不改成停机保号');
});
