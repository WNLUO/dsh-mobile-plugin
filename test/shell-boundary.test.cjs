// 外壳边界守卫：外壳的引用图里不许出现「线路实现」，防止线路代码再溜回外壳、逼用户重启 DSH。
'use strict';

/**
 * 背景：宿主启动时按模块缓存把外壳冻住，改外壳就得重启一次 DSH。所以线路实现必须住在可热换的
 * 「代」里，外壳只做通用装载与持有。
 *
 * 判据是「外壳实际加载了哪些文件」（顺着入口引用算，见 lib/shell/loaded-files.js），不是手写
 * 一份清单——手写的一定会落后，落后一个就会让某一版更新静默不生效。这里用**前缀**兜住整类线路
 * 目录，而不是逐个文件列名：漏列一个就等于没守住。
 *
 * 注意：三条主链路（中转 sidecar / 总控上报 / mux）的实现也搬进了「代」，外壳以「稳定门面 + 提交时
 * 换实例」持有（见 transport-host），它们在下面的名单里。外壳里只剩内核与更新机制本身。
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/** 已经搬进「代」的线路实现目录前缀：外壳的引用图里不许出现其中任何文件。 */
const LINE_IMPL_PREFIXES = [
  'lib/frpc/',
  'lib/tailcat/',
  'lib/p2p/',
  'lib/jdxb/',
  'lib/zeronews/',
  'lib/cloudflared/',
  'lib/remote/',
  // 线路实现、纯计算（服务商清单、地址候选）全住代里；外壳不许引用 relay/ 或 mobile/ 下任何文件。
  'lib/relay/',
  'lib/mobile/',
];
/** 散落在 lib/ 根下、同样住代里的 sidecar 主链路实现（前缀归不进上面的目录，逐个点名）。 */
const LINE_IMPL_FILES = [
  'lib/sidecar-lifecycle.cjs',
  'lib/sidecar-facade.cjs',
  'lib/sidecar-facade-worker.cjs',
];

test('外壳的引用图里不许出现任何线路实现（前缀 + 点名）', async () => {
  const { shellFiles } = await import('../lib/shell/loaded-files.js');
  const files = shellFiles(ROOT);
  assert.ok(files.length > 0, '外壳引用图不该为空：入口算不出来要当场报，别静默放过');
  const byPrefix = files.filter(rel => LINE_IMPL_PREFIXES.some(prefix => rel.startsWith(prefix)));
  const byName = files.filter(rel => LINE_IMPL_FILES.includes(rel));
  const hits = [...new Set([...byPrefix, ...byName])];
  assert.deepEqual(hits, [], `外壳不许静态引用线路实现，请改成由「代」注入：${hits.join('、')}`);
});

test('外壳不许把信封三件套再拉回来（否则改信封/移动鉴权又要重启 DSH）', async () => {
  const { shellFiles } = await import('../lib/shell/loaded-files.js');
  const files = shellFiles(ROOT);
  const back = files.filter(rel => rel.startsWith('lib/shared/e2ee'));
  assert.deepEqual(back, [], `外壳不许静态引用信封模块：它们会把移动端守卫重新拖进外壳、改一次就重启。请让代持有，或注入进外壳：${back.join('、')}`);
});
