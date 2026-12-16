'use strict';

/**
 * 2026-12-15：同机 agent 的本机路由集中在这里装配。
 *
 * 状态、地域、余额、部署、异常通知和凭证写入都只给本机面板用；宿主层匿名 + localOnly 仍在。
 * 把注册动作收在一个文件里，impl.js 只留一行调用，装配层不再被这些固定路由堆高。
 */

import { registerAgentSetupStateRoutes } from './setup-state.js'
import { registerAgentSetupRegionsRoutes } from './setup-regions.js'
import { registerAgentBillingRoutes } from './setup-billing.js'
import { registerAgentDeployRoutes } from './setup-deploy.js'
import { registerAgentSetupNotifyRoutes } from './setup-notify.js'
import { registerAgentSetupSessionRoutes } from './setup-session.js'
import { registerAliyunCredentialRoutes } from './aliyun-credential.js'
import { registerAgentPrepareRoutes } from './setup-prepare.js'
import { registerAgentPermissionsRoutes } from './setup-permissions.js'
import { registerAgentFrpcRoutes } from './setup-frpc.js'

export function mountAgentRoutes({ mount, registerRoute, localOnly, readJson, sendJson, ctx }) {
  mount('agent 搭建状态路由', () => registerAgentSetupStateRoutes({ registerRoute, localOnly, readJson, sendJson }))
  mount('agent 可用地域路由', () => registerAgentSetupRegionsRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 账户余额路由', () => registerAgentBillingRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 自动部署路由', () => registerAgentDeployRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }))
  mount('agent 搭建通知路由', () => registerAgentSetupNotifyRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }))
  mount('agent 搭建会话归档路由', () => registerAgentSetupSessionRoutes({ registerRoute, localOnly, sendJson, ctx }))
  mount('agent 阿里云凭证路由', () => registerAliyunCredentialRoutes({ registerRoute, localOnly, readJson, sendJson }))
  mount('agent 本机环境预取路由', () => registerAgentPrepareRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 权限自检路由', () => registerAgentPermissionsRoutes({ registerRoute, localOnly, sendJson }))
  mount('agent 设备配置路由', () => registerAgentFrpcRoutes({ registerRoute, localOnly, readJson, sendJson }))
}
