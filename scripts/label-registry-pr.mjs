#!/usr/bin/env node
/**
 * 给清单投稿 PR 打「合规待核」标记。
 *
 * CI 的 pull_request 任务在不可信代码上跑、令牌只读；这里由 workflow_run 在基准分支上下文
 * 里接结果，拿写权限只动标签，不合并、不改代码。打标条件：CI 全绿、提交号还是 PR 当前头、
 * 改动只在清单两个文件里、按基准分支的守卫重查 PR 那份清单仍然通过。任何一条不满足就
 * 撤掉标记，等人工读源码定夺。最后一层的意义在于 PR 带的 workflows 可能是旧的，
 * 不能让旧守卫把不合规的新投稿标成「合规」。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LABEL = '合规待核';
const ALLOWED = [
  /^extension-registry\/entries\/[A-Za-z0-9._-]+__[A-Za-z0-9._-]+\.json$/,
  /^extension-registry\/index\.json$/,
];
const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function gh(args, { check = true } = {}) {
  const result = spawnSync('gh', args, { encoding: 'utf8' });
  if (check && result.status !== 0) {
    throw new Error(`${args.join(' ')} 失败：${(result.stderr || result.stdout || '').trim()}`);
  }
  return result.status === 0 ? result.stdout.trim() : '';
}

function removeLabel(pr, repo) {
  gh(['pr', 'edit', pr, '--repo', repo, '--remove-label', LABEL], { check: false });
}

/** 把 PR 那份清单搬进临时目录，用基准分支的 build 守卫重查；PR 自带的旧脚本不算数。 */
function registryCompliant(repo, head) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-label-'));
  try {
    fs.mkdirSync(path.join(tmp, 'entries'));
    fs.mkdirSync(path.join(tmp, 'scripts'));
    fs.copyFileSync(path.join(PLUGIN, 'extension-registry', 'scripts', 'build.mjs'), path.join(tmp, 'scripts', 'build.mjs'));
    const files = gh(['api', `repos/${repo}/contents/extension-registry/entries?ref=${head}`, '--jq', '.[] | select(.name | endswith(".json")) | .name'])
      .split('\n').filter(Boolean);
    if (!files.length) return false;
    for (const file of files) {
      const content = gh(['api', `repos/${repo}/contents/extension-registry/entries/${file}?ref=${head}`, '--jq', '.content']);
      fs.writeFileSync(path.join(tmp, 'entries', file), Buffer.from(content.replace(/\s/g, ''), 'base64'));
    }
    const index = gh(['api', `repos/${repo}/contents/extension-registry/index.json?ref=${head}`, '--jq', '.content']);
    fs.writeFileSync(path.join(tmp, 'index.json'), Buffer.from(index.replace(/\s/g, ''), 'base64'));
    const result = spawnSync(process.execPath, [path.join(tmp, 'scripts', 'build.mjs'), '--check'], { cwd: tmp, encoding: 'utf8' });
    if (result.status !== 0) console.log(result.stderr || result.stdout);
    return result.status === 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const runId = process.env.RUN_ID;
  if (!repo || !runId) throw new Error('缺 GITHUB_REPOSITORY 或 RUN_ID');

  let pr = process.env.PR_NUMBER || '';
  if (!pr) pr = gh(['api', `repos/${repo}/actions/runs/${runId}`, '--jq', '.pull_requests[0].number // empty']);
  if (!/^\d+$/.test(pr)) {
    console.log('这次 CI 运行没有对应 PR，跳过');
    return;
  }

  const head = gh(['pr', 'view', pr, '--repo', repo, '--json', 'headRefOid', '--jq', '.headRefOid']);
  if (process.env.HEAD_SHA && head !== process.env.HEAD_SHA) {
    console.log('CI 跑的不是 PR 当前提交，跳过，等新一轮结果');
    return;
  }

  if (process.env.CONCLUSION !== 'success' || !registryCompliant(repo, head)) {
    removeLabel(pr, repo);
    console.log('CI 没全绿或清单不合新规，撤掉标记');
    return;
  }

  const files = gh(['pr', 'diff', pr, '--repo', repo, '--name-only']).split('\n').filter(Boolean);
  if (!files.length || files.some((file) => !ALLOWED.some((pattern) => pattern.test(file)))) {
    removeLabel(pr, repo);
    console.log('改动不只清单那两个文件，不打标');
    return;
  }

  gh(['label', 'create', LABEL, '--repo', repo, '--color', '0E8A16', '--description', '清单 CI 全绿，待人工读源码定夺'], { check: false });
  gh(['pr', 'edit', pr, '--repo', repo, '--add-label', LABEL]);
  console.log(`已给 #${pr} 打上「${LABEL}」`);
}

main();
