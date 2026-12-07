/**
 * 守卫：宿主兼容范围体检只认该认的东西。
 *
 * 为什么值得单独钉：这条体检的结果直接决定发版能不能过，而它判断错的两个方向都很难
 * 在别处发现 —— 放过一条「范围接不住新宿主」，用户那边插件装不上；错报一条，发版被
 * 一个无关的标签拦住，下次就会有人把这条检查关掉。所以这里钉的是取舍：只看 next /
 * alpha、只认 `@deepseek-ai/*` 的 peer、单版与多版的返回形状都要认。
 *
 * 不碰网络：网那一段与 npm 的解析同源，钉它等于在测 npm；这里只钉我们自己写的那几行。
 *
 * 运行：node --test scripts/host-range-check.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  asVersionList,
  channelTargets,
  findMisses,
  peerRanges,
} from './host-range-check.mjs';

test('只挑 @deepseek-ai 的 dsh / cordis / schemastery peer，别的声明不掺和', () => {
  const peers = peerRanges({
    peerDependencies: {
      '@deepseek-ai/dsh-tools': '^0.2.3-alpha.1',
      'some-other-pkg': '^1.0.0',
      '@appica/ui-react': '1.2.0',
      '@deepseek-ai/cordis': '>=4.0.1',
      '@deepseek-ai/schemastery': '>=3.18.1',
    },
  });
  assert.deepEqual(
    peers.map((peer) => peer.name),
    ['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/schemastery'],
  );
  assert.equal(peers[1].range, '^0.2.3-alpha.1');
});

test('渠道只取 next 与 alpha，缺的与不像版本号的跳过', () => {
  assert.deepEqual(
    channelTargets({ latest: '0.0.1-rc.1', next: '0.2.2-rc.5', alpha: '0.2.3-alpha.4' }),
    [{ tag: 'next', version: '0.2.2-rc.5' }, { tag: 'alpha', version: '0.2.3-alpha.4' }],
  );
  // latest 常是早年占位的 0.0.1-rc.1，与用户实际装到的那一代无关，不能拿来判。
  assert.deepEqual(channelTargets({ latest: '0.0.1-rc.1' }), []);
  assert.deepEqual(channelTargets({ next: 'unknown' }), []);
  assert.deepEqual(channelTargets(undefined), []);
});

test('接不住的要逐条报出来，接得住的不能误报', () => {
  const misses = findMisses([
    {
      name: '@deepseek-ai/dsh-tools',
      range: '^0.2.2-rc.1 || ^0.2.3-alpha.1',
      tags: { next: '0.2.2-rc.5', alpha: '0.2.4-alpha.1' },
      matched: ['0.2.2-rc.5', '0.2.3-alpha.1'],
    },
    {
      name: '@deepseek-ai/cordis',
      range: '>=4.2.0-alpha.1 <4.2.1-0',
      tags: { next: '4.2.0-alpha.3' },
      matched: ['4.2.0-alpha.3'],
    },
  ]);
  assert.deepEqual(misses, [{
    name: '@deepseek-ai/dsh-tools',
    range: '^0.2.2-rc.1 || ^0.2.3-alpha.1',
    tag: 'alpha',
    version: '0.2.4-alpha.1',
  }]);
});

test('npm 的返回形状两种都认：只命中一版是裸字符串，多版是数组', () => {
  assert.deepEqual(asVersionList('"0.2.3-alpha.1"'), ['0.2.3-alpha.1']);
  assert.deepEqual(asVersionList('["0.2.2-rc.5","0.2.3-alpha.4"]'), ['0.2.2-rc.5', '0.2.3-alpha.4']);
  assert.deepEqual(asVersionList(''), []);
  assert.deepEqual(asVersionList('not json'), []);
  assert.deepEqual(asVersionList('{"error":"E404"}'), []);
});
