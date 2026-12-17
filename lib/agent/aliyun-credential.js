'use strict';

/**
 * 2026-12-15：网页填写阿里云凭证后，由本机接口直接写入阿里云 CLI 配置。
 *
 * Secret 不进对话、不进 setup-state、不进进程参数、不写日志；只落到本机 CLI 自己的配置文件，
 * 权限 0600。宿主层匿名 + localOnly，跨站和中转代转进不来。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PROFILE_RE = /^[A-Za-z0-9_-]{1,40}$/;

function configPath() {
  return path.join(os.homedir(), '.aliyun', 'config.json');
}

function bad(message) {
  return { ok: false, error: { code: 'bad-request', message } };
}

function registerAliyunCredentialRoutes({ registerRoute, localOnly, readJson, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/aliyun-credential',
    auth: 'anonymous',
    handler: localOnly('POST', async (req, res) => {
      const body = (await readJson(req)) || {};
      const id = typeof body.accessKeyId === 'string' ? body.accessKeyId.trim() : '';
      const secret = typeof body.accessKeySecret === 'string' ? body.accessKeySecret.trim() : '';
      const region = typeof body.regionId === 'string' ? body.regionId.trim() : 'cn-chengdu';
      const profile = typeof body.profileName === 'string' && body.profileName.trim() ? body.profileName.trim() : 'opc-test';
      if (!id || !secret) return sendJson(res, 400, bad('需要 AccessKey ID 和 AccessKey Secret'));
      if (id.length > 200 || secret.length > 400) return sendJson(res, 400, bad('凭证长度不合法'));
      if (!PROFILE_RE.test(profile)) return sendJson(res, 400, bad('配置名只能用字母、数字、下划线和连字符'));
      if (!/^[a-z0-9-]{2,40}$/.test(region)) return sendJson(res, 400, bad('地域 ID 不合法'));

      try {
        const file = configPath();
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        let config = {};
        try {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (parsed && typeof parsed === 'object') config = parsed;
        } catch { /* 新机器没有配置就建一份 */ }
        const profiles = Array.isArray(config.profiles) ? config.profiles : [];
        const nextProfile = {
          name: profile,
          mode: 'AK',
          access_key_id: id,
          access_key_secret: secret,
          region_id: region,
          output_format: 'json',
          language: 'zh',
        };
        const index = profiles.findIndex((item) => item && item.name === profile);
        if (index >= 0) profiles[index] = nextProfile;
        else profiles.push(nextProfile);
        config.profiles = profiles;
        config.current = profile;

        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(tmp, file);
        fs.chmodSync(file, 0o600);
        sendJson(res, 200, { ok: true, profile, region });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: { code: 'write-failed', message: String(error?.message || error) } });
      }
    }),
  });
}

module.exports = { registerAliyunCredentialRoutes };
