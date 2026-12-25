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
