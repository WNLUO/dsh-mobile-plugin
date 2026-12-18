// 2026-12-15：一键搭建第 3 步的交换机不能取 VSwitch[0]，要落在支持该规格与 cloud_essd 的可用区。
// 2026-12-16：磁盘 StatusCategory 为空串时仍按字段缺失容忍、可选有货可用区；明确 WithoutStock 仍拒。
// 2026-12-18：新建交换机后必须轮询到 Available 再给 RunInstances，Pending 下单会报 IncorrectVSwitchStatus。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ensure-vswitch-'));

const SOURCE = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');

function switches(...items) {
  return { VSwitches: { VSwitch: items } };
}

function stock(...zoneIds) {
  return {
    AvailableZones: {
      AvailableZone: zoneIds.map((zoneId) => ({
        ZoneId: zoneId,
        Status: 'Available',
        StatusCategory: 'WithStock',
        AvailableResources: {
          AvailableResource: [{
            Type: 'SystemDisk',
            SupportedResources: {
              SupportedResource: [{ Value: 'cloud_essd', Status: 'Available', StatusCategory: 'WithStock' }],
            },
          }],
        },
      })),
    },
  };
}

test('第一个交换机在不支持 cloud_essd 的可用区时，改选有货可用区的交换机', async () => {
  const { pickVSwitchId } = await import('../lib/agent/setup-deploy.js');
  const id = pickVSwitchId(
    switches(
      { VSwitchId: 'vsw-a', ZoneId: 'cn-chengdu-a' },
      { VSwitchId: 'vsw-b', ZoneId: 'cn-chengdu-b' },
    ),
    stock('cn-chengdu-b'),
  );
  assert.equal(id, 'vsw-b');
});

test('有货可用区里没有交换机时返回空，交给执行器给出明确引导', async () => {
  const { pickVSwitchId } = await import('../lib/agent/setup-deploy.js');
  const id = pickVSwitchId(
    switches({ VSwitchId: 'vsw-a', ZoneId: 'cn-chengdu-a' }),
    stock('cn-chengdu-b'),
  );
  assert.equal(id, null);
});

test('cloud_essd 售罄的可用区不算可选，不拿死可用区的交换机下单', async () => {
  const { pickVSwitchId } = await import('../lib/agent/setup-deploy.js');
  const soldOut = stock('cn-chengdu-b');
  const zone = soldOut.AvailableZones.AvailableZone[0];
  zone.Status = 'SoldOut';
  zone.StatusCategory = 'WithoutStock';
  zone.AvailableResources.AvailableResource[0].SupportedResources.SupportedResource[0].Status = 'SoldOut';
  zone.AvailableResources.AvailableResource[0].SupportedResources.SupportedResource[0].StatusCategory = 'WithoutStock';
  assert.equal(pickVSwitchId(switches({ VSwitchId: 'vsw-b', ZoneId: 'cn-chengdu-b' }), soldOut), null);
});

test('磁盘项只回 Status=Available、不带 StatusCategory 时仍可选（部分地域老接口）', async () => {
  const { pickVSwitchId } = await import('../lib/agent/setup-deploy.js');
  const available = stock('cn-chengdu-b');
  const item = available.AvailableZones.AvailableZone[0].AvailableResources.AvailableResource[0].SupportedResources.SupportedResource[0];
  delete item.StatusCategory;
  assert.equal(pickVSwitchId(switches({ VSwitchId: 'vsw-b', ZoneId: 'cn-chengdu-b' }), available), 'vsw-b');
});

test('磁盘项明确无货（StatusCategory=WithoutStock）仍拒，不因缺字段放宽把真售罄当有货', async () => {
  const { pickVSwitchId } = await import('../lib/agent/setup-deploy.js');
  const available = stock('cn-chengdu-b');
  const item = available.AvailableZones.AvailableZone[0].AvailableResources.AvailableResource[0].SupportedResources.SupportedResource[0];
  item.StatusCategory = 'WithoutStock';
  assert.equal(pickVSwitchId(switches({ VSwitchId: 'vsw-b', ZoneId: 'cn-chengdu-b' }), available), null);
});

test('磁盘项 StatusCategory 为空串时仍按字段缺失容忍、可选有货可用区', async () => {
  const { pickVSwitchId } = await import('../lib/agent/setup-deploy.js');
  const available = stock('cn-chengdu-b');
  const item = available.AvailableZones.AvailableZone[0].AvailableResources.AvailableResource[0].SupportedResources.SupportedResource[0];
  item.StatusCategory = '';
  assert.equal(pickVSwitchId(switches({ VSwitchId: 'vsw-b', ZoneId: 'cn-chengdu-b' }), available), 'vsw-b');
});

test('空串容忍不放宽明确无货：磁盘项 StatusCategory=WithoutStock 仍拒', async () => {
  const { pickVSwitchId } = await import('../lib/agent/setup-deploy.js');
  const available = stock('cn-chengdu-b');
  const item = available.AvailableZones.AvailableZone[0].AvailableResources.AvailableResource[0].SupportedResources.SupportedResource[0];
  item.StatusCategory = '';
  assert.equal(pickVSwitchId(switches({ VSwitchId: 'vsw-b', ZoneId: 'cn-chengdu-b' }), available), 'vsw-b');
  item.StatusCategory = 'WithoutStock';
  assert.equal(pickVSwitchId(switches({ VSwitchId: 'vsw-b', ZoneId: 'cn-chengdu-b' }), available), null);
});

test('执行器查 cloud_essd 能力并按可用区挑交换机，不给错误可用区硬下单', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  assert.doesNotMatch(source, /VSwitch\?\.\[0\]\?\.VSwitchId/);
  assert.match(source, /'--DestinationResource', 'SystemDisk'/);
  assert.match(source, /'--SystemDiskCategory', DISK_CATEGORY/);
  assert.match(source, /pickVSwitchId\(switches, available\)/);
  // 需求变更：现有交换机都不在有货可用区时脚本自己 CreateVSwitch，不再让用户去控制台建。
  assert.match(source, /'vpc', 'CreateVSwitch'/);
  assert.match(source, /availableZones/);
  assert.doesNotMatch(source, /请到控制台在支持的可用区新建交换机/);
});

test('新交换机网段从 VPC 网段派生、跳过已用，绝不算出非法网段', async () => {
  const { chooseSubnetCidr } = await import('../lib/agent/setup-deploy.js');
  assert.equal(chooseSubnetCidr('10.0.0.0/16', []), '10.0.1.0/24');
  assert.equal(chooseSubnetCidr('10.0.0.0/16', ['10.0.1.0/24']), '10.0.2.0/24');
  assert.equal(chooseSubnetCidr('172.16.0.0/16', ['172.16.1.0/24', '172.16.2.0/24']), '172.16.3.0/24');
  assert.equal(chooseSubnetCidr('not-a-cidr', []), '');
  const all = Array.from({ length: 254 }, (_, i) => `10.1.${i + 1}.0/24`);
  assert.equal(chooseSubnetCidr('10.1.0.0/16', all), '', '网段占满回空，不硬造');
});

test('默认 VPC 常见 /12 网段也能派生 /24，不再只认 /16', async () => {
  const { chooseSubnetCidr } = await import('../lib/agent/setup-deploy.js');
  assert.equal(chooseSubnetCidr('172.16.0.0/12', []), '172.16.1.0/24');
  assert.equal(chooseSubnetCidr('172.16.0.0/12', ['172.16.1.0/24']), '172.16.2.0/24');
  assert.equal(chooseSubnetCidr('10.0.0.0/24', []), '10.0.0.0/24');
  assert.equal(chooseSubnetCidr('10.0.0.0/25', []), '', '比 /24 小的网段放不下 /24');
});

test('账号没有 VPC 时自动创建默认 VPC，已有 VPC 时不重复创建', async () => {
  const { ensureDefaultVpc } = await import('../lib/agent/setup-deploy.js');
  const calls = [];
  const runFn = async (args) => {
    calls.push(args);
    if (args[0] === 'vpc' && args[1] === 'DescribeVpcs') return { Vpcs: { Vpc: [] } };
    if (args[0] === 'vpc' && args[1] === 'CreateDefaultVpc') return { VpcId: 'vpc-new' };
    if (args[0] === 'vpc' && args[1] === 'DescribeVpcAttribute') {
      return { Status: 'Available', CidrBlock: '172.16.0.0/12', VpcId: 'vpc-new' };
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const vpcs = await ensureDefaultVpc({ runFn, sleepFn: async () => {}, regionId: 'cn-chengdu' });
  assert.equal(vpcs.Vpcs.Vpc[0].VpcId, 'vpc-new');
  assert.equal(vpcs.Vpcs.Vpc[0].CidrBlock, '172.16.0.0/12');
  assert.ok(calls.some((args) => args[1] === 'CreateDefaultVpc'), '没有 VPC 必须创建默认 VPC');

  const existing = [];
  const existingRun = async (args) => {
    existing.push(args);
    if (args[1] === 'DescribeVpcs') return { Vpcs: { Vpc: [{ VpcId: 'vpc-old', CidrBlock: '10.0.0.0/16' }] } };
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const kept = await ensureDefaultVpc({ runFn: existingRun, sleepFn: async () => {}, regionId: 'cn-chengdu' });
  assert.equal(kept.Vpcs.Vpc[0].VpcId, 'vpc-old');
  assert.ok(!existing.some((args) => args[1] === 'CreateDefaultVpc'), '已有 VPC 不重复创建');
});

test('执行器在没 VPC 时走自动创建，不再直接报死', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  assert.match(source, /'vpc', 'CreateDefaultVpc'/);
  assert.match(source, /DescribeVpcAttribute/);
  assert.match(source, /ensureDefaultVpc\(\)/);
  assert.doesNotMatch(source, /if \(!vpcIds\.length\) throw new Error\('没有可用的 VPC'\)/);
});

test('新建交换机等到 Available 才返回，不再拿 Pending 去 RunInstances', async () => {
  const { waitVSwitchAvailable } = await import('../lib/agent/setup-deploy.js');
  const statuses = ['Pending', 'Pending', 'Available'];
  const calls = [];
  const sleeps = [];

  await waitVSwitchAvailable('vsw-new', {
    runFn: async (args) => {
      calls.push(args);
      return { VSwitches: { VSwitch: [{ VSwitchId: 'vsw-new', Status: statuses.shift() }] } };
    },
    sleepFn: async (ms) => { sleeps.push(ms); },
    regionId: 'cn-chengdu',
    attempts: 5,
    interval: 3000,
  });

  assert.equal(calls.length, 3, '前两次 Pending 后第三次 Available 就该往下走');
  assert.deepEqual(calls[0], ['vpc', 'DescribeVSwitches', '--RegionId', 'cn-chengdu', '--VSwitchId', 'vsw-new']);
  assert.deepEqual(sleeps, [3000, 3000], '成功之后不再多等一轮');
});

test('交换机一直没到 Available：到上限就报清楚，不无限等', async () => {
  const { waitVSwitchAvailable } = await import('../lib/agent/setup-deploy.js');
  let calls = 0;

  await assert.rejects(waitVSwitchAvailable('vsw-stuck', {
    runFn: async () => { calls += 1; return { VSwitches: { VSwitch: [{ Status: 'Pending' }] } }; },
    sleepFn: async () => {},
    regionId: 'cn-chengdu',
    attempts: 3,
    interval: 1000,
  }), /vsw-stuck.*仍是 Pending/);

  assert.equal(calls, 3, '探到上限就收手，不能一直轮询');
});

test('执行器把就绪确认放在落状态与 RunInstances 之前', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const wait = source.indexOf('await waitVSwitchAvailable(newId)');
  const write = source.indexOf('current.vSwitchId = newId');
  assert.ok(wait >= 0, '新建交换机后必须等 Available');
  assert.ok(write > wait, '等成就绪再落状态并返回，RunInstances 拿到的才不是 Pending');
});
