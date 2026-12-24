// 本次改动：反馈 6618:19735 —— 把本机实绑局域网入口取值器交给设备配置路由，frpc localPort 不再写死。
'use strict';

/**
 * 2026-12-15：同机 agent 的本机路由集中在这里装配。
 *
 * 状态、地域、余额、部署、异常通知和凭证写入都只给本机面板用；宿主层匿名 + localOnly 仍在。
 * 把注册动作收在一个文件里，impl.js 只留一行调用，装配层不再被这些固定路由堆高。
 *
 * 2026-12-17：挂载主账号浏览器授权路由（aliyun-oauth），替换旧 RAM 子账号 + AccessKey 流程。
 * 2026-12-17：这里刻意用 createRequire 而不是静态 import 加载各 agent 模块。外壳换代靠
 * `evictCommonJsTree` 清 require.cache 来让子模块换上新代码；静态 ESM import 不进那个缓存，
 * 结果就是「reload 报成功、界面也刷了，同机 agent 口却还是上一版实现」（实测：改了凭证校验
 * 的分类，宿主仍返回旧文案）。用 require 加载这些 ESM 子模块后它们进了 require.cache，
 * 换代清理就能真正把它们换掉，dev 本机改动才生效。
 */

const { registerAgentSetupStateRoutes } = require('./setup-state.js')
const { registerAgentSetupRegionsRoutes } = require('./setup-regions.js')
const { registerAgentBillingRoutes } = require('./setup-billing.js')
const { registerAgentDeployRoutes } = require('./setup-deploy.js')
const { registerAgentSetupNotifyRoutes } = require('./setup-notify.js')
const { registerAgentSetupSessionRoutes } = require('./setup-session.js')
const { registerAliyunCredentialRoutes } = require('./aliyun-credential.js')
const { registerAgentOAuthRoutes } = require('./aliyun-oauth.js')
const { registerAgentPrepareRoutes } = require('./setup-prepare.js')
const { registerAgentPermissionsRoutes } = require('./setup-permissions.js')
const { registerAgentFrpcRoutes } = require('./setup-frpc.js')

function mountAgentRoutes({ mount, registerRoute, localOnly, readJson, sendJson, ctx, lanPortInUse }) {
  mount('agent 搭建状态路由', () => registerAgentSetupStateRoutes({ registerRoute, localOnly, readJson, sendJson }))
  mount('agent 可用地域路由', () => registerAgentSetupRegionsRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 账户余额路由', () => registerAgentBillingRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 自动部署路由', () => registerAgentDeployRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }))
  mount('agent 搭建通知路由', () => registerAgentSetupNotifyRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }))
  mount('agent 搭建会话归档路由', () => registerAgentSetupSessionRoutes({ registerRoute, localOnly, sendJson, ctx }))
  mount('agent 阿里云凭证路由', () => registerAliyunCredentialRoutes({ registerRoute, localOnly, readJson, sendJson }))
  mount('agent 阿里云主账号授权路由', () => registerAgentOAuthRoutes({ registerRoute, localOnly, readJson, sendJson }))
  mount('agent 本机环境预取路由', () => registerAgentPrepareRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 权限自检路由', () => registerAgentPermissionsRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 设备配置路由', () => registerAgentFrpcRoutes({ registerRoute, localOnly, readJson, sendJson, lanPortInUse }))
}

module.exports = { mountAgentRoutes };
