// 用途：统一导出远程电脑客户端协议引擎的全部可用接口。
'use strict';

const crypto = require('./crypto.cjs');
const transport = require('./transport.cjs');
const router = require('./router.cjs');
const local = require('./local.cjs');
const headers = require('./local-headers.cjs');
const upstream = require('./local-upstream.cjs');
const localPort = require('./local-port.cjs');
const notice = require('./browser-notice.cjs');
const shortcut = require('./shortcut-bridge.cjs');
const loading = require('./loading-page.cjs');
const store = require('./store.cjs');
const controller = require('./controller.cjs');
const network = require('./network.cjs');
const e2ee = require('./shared/e2ee.cjs');
const routeOrder = require('./shared/route-order.cjs');
const routeChannels = require('./shared/route-channels.cjs');

module.exports = {
  // 协议常量与密钥/密封帧
  VERSION: crypto.VERSION,
  MAX_FRAME: crypto.MAX_FRAME,
  MAX_MESSAGE: crypto.MAX_MESSAGE,
  MAX_HANDSHAKE: crypto.MAX_HANDSHAKE,
  HOUR: crypto.HOUR,
  PAIR_PATH: transport.PAIR_PATH,
  TUNNEL_PATH: transport.TUNNEL_PATH,
  random: crypto.random,
  json: crypto.json,
  error: crypto.error,
  keyBytes: crypto.keyBytes,
  pairKeys: crypto.pairKeys,
  connectionKeys: crypto.connectionKeys,
  sealJson: crypto.sealJson,
  openJson: crypto.openJson,
  parseMessage: crypto.parseMessage,
  frameCodec: crypto.frameCodec,
  codecs: crypto.codecs,
  sendFrame: crypto.sendFrame,
  secureStream: crypto.secureStream,
  endpoint: crypto.endpoint,

  // 配对与加密传输（客户端侧）
  parseInvitation: transport.parseInvitation,
  pairComputer: transport.pairComputer,
  openRemoteStream: transport.openRemoteStream,
  probeRemote: transport.probeRemote,
  callRemoteControl: transport.callRemoteControl,

  // 选路
  createRemoteRouter: router.createRemoteRouter,
  createRoutePolicy: routeOrder.createRoutePolicy,
  ROUTE_CHANNELS: routeChannels.ROUTE_CHANNELS,

  // 本机网页入口与请求边界
  createLocalGateway: local.createLocalGateway,
  LEASE_MS: local.LEASE_MS,
  OPEN_MS: local.OPEN_MS,
  sameOrigin: headers.sameOrigin,
  cookieOf: headers.cookieOf,
  requestPath: headers.requestPath,
  upstreamHeaders: headers.upstreamHeaders,
  rememberCookies: headers.rememberCookies,
  responseHeaders: headers.responseHeaders,
  safeRoutes: headers.safeRoutes,
  createUpstream: upstream.createUpstream,
  preferredPortOf: localPort.preferredPortOf,
  nextPort: localPort.nextPort,
  CACHE_PORT_MIN: localPort.CACHE_PORT_MIN,
  CACHE_PORT_SPAN: localPort.CACHE_PORT_SPAN,
  PORT_STEPS: localPort.PORT_STEPS,
  noticeScript: notice.noticeScript,
  shellScript: notice.shellScript,
  createNoticeTransform: notice.createNoticeTransform,
  shortcutBridgeScript: shortcut.shortcutBridgeScript,
  loadingPageHtml: loading.loadingPageHtml,
  READY_PATH: loading.READY_PATH,
  READY_PARAM: loading.READY_PARAM,

  // 绑定仓库与控制器
  createRemoteStore: store.createRemoteStore,
  defaultFile: store.defaultFile,
  createRemoteController: controller.createRemoteController,
  REMOTE_ERROR_TEXT: controller.REMOTE_ERROR_TEXT,
  REMOTE_ERROR_FALLBACK: controller.REMOTE_ERROR_FALLBACK,

  // 网络变化监听
  createNetworkMonitor: network.createNetworkMonitor,
  interfacesOf: network.interfacesOf,
  NETWORK_SETTLE_MS: network.NETWORK_SETTLE_MS,

  // 底层加密原语（供对端做向量校验或自定义握手）
  e2ee,
};
