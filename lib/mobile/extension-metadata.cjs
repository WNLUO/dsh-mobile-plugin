// 2026-12-12：APP 移除本机年龄声明，删掉 ageRating 的解析与透传。
// 扩展目录声明：来源与用途只透传作者提供的事实。
'use strict';

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function httpsOrNull(value) {
  const text = textOrNull(value);
  if (!text) return null;
  try { return new URL(text).protocol === 'https:' ? text : null; } catch { return null; }
}

function metadataOf(value) {
  const row = value && typeof value === 'object' ? value : {};
  return {
    purpose: textOrNull(row.purpose) || textOrNull(row.description),
    sourceUrl: httpsOrNull(row.sourceUrl),
    publicUrl: httpsOrNull(row.publicUrl),
  };
}

/** package.json 的仓库写法有字符串与对象两种；它是来源地址，不是公共详情页。 */
function packageSourceUrl(manifest) {
  const repository = manifest && manifest.repository;
  const raw = typeof repository === 'string' ? repository : repository && repository.url;
  return httpsOrNull(typeof raw === 'string' ? raw.replace(/^git\+/, '').replace(/\.git$/, '') : null)
    || httpsOrNull(manifest && manifest.homepage);
}

module.exports = { metadataOf, httpsOrNull, packageSourceUrl };
