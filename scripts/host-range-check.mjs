/**
 * 宿主兼容范围体检：现在能装到的 DSH，我们的 peer 声明还接不接得住。
 *
 * 为什么要在发版前问一次 npm：声明漏一代的后果是**静默降级**——宿主照常起来、手机照常
 * 连上，只是装载预检把那几行判成不兼容、整行禁用，用户看到的是「模型说没有这个工具」
 * 或者插件装不上。而「抬代」这件事没有任何东西会提醒：`test/compat-range.test.cjs`
 * 钉的是我们手写的 `REQUIRED_TRACK` 常量，常量不动它就一直是绿的。
 *
 * 判据不用自己写 semver：直接让 npm 用它自己那套解析我们的范围，把命中的版本列出来，
 * 再看渠道标签指的是哪一版在不在里面。这样与用户 `npm install` 时的判定同源，不会分叉。
 *
 * 只看 `next` 与 `alpha` 两个渠道标签：`latest` 在这几个包上常是早年占位的 `0.0.1-rc.1`，
 * 与用户实际装到的那一代无关。
 *
 * 网络拿不到（离线、npm 不在、registry 不通）时整条跳过，不挡发版：发版被网络抖一下拦
 * 下来比漏检更亏，而漏检的结果在下次联网跑预检时会补上。
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 参与体检的 peer：我们对外声明要共存的官方包。 */
const WATCHED = /^@deepseek-ai\/(dsh-|cordis$|schemastery$)/;

/**
 * 声明里要体检的那些 peer。
 *
 * @param {{ peerDependencies?: Record<string, string>, devDependencies?: Record<string, string> }} manifest
 * @returns {Array<{ name: string, range: string }>}
 */
export function peerRanges(manifest) {
  const peers = manifest?.peerDependencies ?? {};
  return Object.keys(peers)
    .filter((name) => WATCHED.test(name))
    .sort()
    .map((name) => ({ name, range: String(peers[name]) }));
}

/**
 * 渠道标签 → 要核的版本。缺标签、值不是版本号样子的都跳过。
 *
 * @param {Record<string, string>} distTags
 * @returns {Array<{ tag: string, version: string }>}
 */
export function channelTargets(distTags) {
  const out = [];
  for (const tag of ['next', 'alpha']) {
    const version = distTags?.[tag];
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+/.test(version)) continue;
    out.push({ tag, version });
  }
  return out;
}

/**
 * 把「我们声明的范围命中了哪些版本」与「渠道指向哪一版」对一遍。
 *
 * @param {Array<{ name: string, range: string, tags: Record<string, string>, matched: string[] }>} entries
 * @returns {Array<{ name: string, range: string, tag: string, version: string }>} 接不住的
 */
export function findMisses(entries) {
  const misses = [];
  for (const entry of entries) {
    const matched = new Set(entry.matched);
    for (const { tag, version } of channelTargets(entry.tags)) {
      if (!matched.has(version)) misses.push({ name: entry.name, range: entry.range, tag, version });
    }
  }
  return misses;
}

/** `npm view <spec> version --json` 只命中一版时是裸字符串，多版时是数组。 */
export function asVersionList(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter((item) => typeof item === 'string' && /^\d+\.\d+\.\d+/.test(item));
}

function npmView(args) {
  const result = spawnSync('npm', ['view', ...args, '--json'], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  if (result.error) return { ok: false, reason: result.error.message };
  const stdout = (result.stdout ?? '').trim();
  const stderr = (result.stderr ?? '').trim();
  if (result.status !== 0) {
    // E404 是「这个 spec 没有任何版本命中」，与「连不上」要分开：前者说明范围写废了。
    if (/E404|No match found/.test(stderr + stdout)) return { ok: true, empty: true, stdout, stderr };
    return { ok: false, reason: stderr.split('\n')[0] || `npm view 退出码 ${result.status}` };
  }
  return { ok: true, empty: false, stdout, stderr };
}

/**
 * 逐个 peer 问 npm：渠道指向的版本在不在我们声明的范围里。
 *
 * @param {Array<{ name: string, range: string }>} peers
 * @param {() => void} log 每个包一行
 * @returns {{ skipped: string | null, misses: Array<{ name: string, range: string, tag: string, version: string }> }}
 */
export function runHostRangeCheck(peers, log = () => {}) {
  const entries = [];
  for (const peer of peers) {
    const tags = npmView([peer.name, 'dist-tags']);
    if (!tags.ok) return { skipped: `取不到 ${peer.name} 的渠道标签：${tags.reason}`, misses: [] };
    let parsedTags;
    try {
      parsedTags = JSON.parse(tags.stdout);
    } catch {
      return { skipped: `${peer.name} 的渠道标签不是合法 JSON`, misses: [] };
    }
    const targets = channelTargets(parsedTags);
    if (targets.length === 0) {
      log(`· ${peer.name} 没有 next / alpha 标签，跳过一个`);
      continue;
    }
    const accepted = npmView([`${peer.name}@${peer.range}`, 'version']);
    if (!accepted.ok) return { skipped: `解析 ${peer.name} 的范围失败：${accepted.reason}`, misses: [] };
    const matched = accepted.empty ? [] : asVersionList(accepted.stdout);
    entries.push({ ...peer, tags: parsedTags, matched });
    for (const { tag, version } of targets) {
      log(`· ${peer.name} ${tag} ${version} ${matched.includes(version) ? '接纳' : '接不住'}`);
    }
  }
  return { skipped: null, misses: findMisses(entries) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { readFileSync } = await import('node:fs');
  const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const result = runHostRangeCheck(peerRanges(manifest), (line) => process.stdout.write(`${line}\n`));
  if (result.skipped) {
    process.stdout.write(`跳过：${result.skipped}\n`);
    process.exit(0);
  }
  if (result.misses.length > 0) {
    for (const miss of result.misses) {
      process.stdout.write(`✘ ${miss.name} 的 ${miss.range} 接不住 ${miss.tag} ${miss.version}\n`);
    }
    process.exit(1);
  }
  process.stdout.write('✔ 声明的范围接纳现在的宿主\n');
}
