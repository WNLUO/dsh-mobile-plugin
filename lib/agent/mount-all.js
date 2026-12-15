'use strict';

/**
 * 2026-12-15：同机 agent 的六条本机路由集中在这里装配。
 *
 * 状态、地域、余额、部署、异常通知和凭证写入都只给本机面板用；宿主层匿名 + localOnly 仍在。
 * 把注册动作收在一个文件里，impl.js 只留一行调用，装配层不再被这些固定路由堆高。
 */

const { registerAgentSetupStateRoutes } = require('./setup-state.js')
const { registerAgentSetupRegionsRoutes } = require('./setup-regions.js')
const { registerAgentBillingRoutes } = require('./setup-billing.js')
const { registerAgentDeployRoutes } = require('./setup-deploy.js')
const { registerAgentSetupNotifyRoutes } = require('./setup-notify.js')
const { registerAliyunCredentialRoutes } = require('./aliyun-credential.js')

function mountAgentRoutes({ mount, registerRoute, localOnly, readJson, sendJson, ctx }) {
  mount('agent 搭建状态路由', () => registerAgentSetupStateRoutes({ registerRoute, localOnly, readJson, sendJson }))
  mount('agent 可用地域路由', () => registerAgentSetupRegionsRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 账户余额路由', () => registerAgentBillingRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 自动部署路由', () => registerAgentDeployRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }))
  mount('agent 搭建通知路由', () => registerAgentSetupNotifyRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }))
  mount('agent 阿里云凭证路由', () => registerAliyunCredentialRoutes({ registerRoute, localOnly, readJson, sendJson }))
}

module.exports = { mountAgentRoutes }
