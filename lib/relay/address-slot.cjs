// 2026-12-27（Tailscale 兼容）：preferredLanAddress 的允许集合加上 overlayCandidates（100.64/10），
// 面板能把 Tailscale 地址选成「手机优先」；直连地址那一格的口径一个字没动。
// 2026-12-18：手机侧不再有写入口，这道校验只剩控制面在用。
'use strict';

/**
 * 什么地址能进哪一栏 —— 控制面 `/api/relay/config` 那条写入口
 * 用的校验。返回一句中文错误，空串表示没问题。手机侧只读，不写这几格。
 *
 *  - 优先的局域网地址必须在这台电脑当前检测到的局域网 / overlay / 公网候选里（空串 = 清掉，
 *    合法）。候选拿不到时（端口没监听 / 局域网关）不硬拦，交给排序层按「不在清单里」自然忽略。
 *  - 直连地址必须是一条完整的 http(s) 地址：产候选的 `manualCandidate` 只认带 http:// 或
 *    https:// 的值，裸写 IP / 域名存进去永远不生效，二维码那边也拿不到这条。
 *  - 直连地址不能填成某条中转：两者是不同通道，串栏正是「局域网栏出现中转地址」的根源。
 *
 * 这里只拦「存了也不会生效」的值（格式判据直接复用产候选那一份），不碰候选顺序
 * （`orderCandidates` 的语义不变）。100.64/10 里**只有 Tailscale / WireGuard 网卡上那种**
 * 算合法候选（`overlayCandidates`），ISP 的 CGNAT 地址照旧不在允许集合里 —— 后者手机拨不到，
 * 自动广播还有拨错人的风险。
 */

const core = require('./core.js');
const { lanCandidates, overlayCandidates, publicCandidates, manualCandidate } = require('./lan-network.cjs');

/** 文案只此一份，两条路径报同一句，不各写各的。 */
const PREFERRED_NOT_DETECTED = '优先的局域网地址不在这台电脑当前检测到的地址里';
const MANUAL_NOT_URL = '直连地址要写成完整地址：带 http:// 或 https://，例如 http://100.120.249.95:51887（裸写主机名或 IP 存进去不会生效）';
const MANUAL_IS_RELAY = '直连地址不能填成中转地址：这两条是不同通道，请把中转填到中转那一栏';

function addressSlotProblem(patch, state, port) {
  if (patch.preferredLanAddress) {
    const candidates = [...lanCandidates(port), ...overlayCandidates(port), ...publicCandidates(port)]
      .map((item) => String((item && item.address) || '').trim()).filter(Boolean);
    if (candidates.length && !candidates.includes(patch.preferredLanAddress)) return PREFERRED_NOT_DETECTED;
  }
  if (patch.manualLanUrl) {
    // 与产候选同一把尺子：`manualCandidate` 返回 null 的值，保存下来也进不了候选 / 二维码。
    if (!manualCandidate(patch.manualLanUrl)) return MANUAL_NOT_URL;
    const want = core.normalizeRelayUrl(patch.manualLanUrl);
    const relays = [state.relayUrl, ...(Array.isArray(state.relayUrls) ? state.relayUrls : [])]
      .map((url) => (typeof url === 'string' ? core.normalizeRelayUrl(url) : '')).filter(Boolean);
    if (want && relays.includes(want)) return MANUAL_IS_RELAY;
  }
  return '';
}

module.exports = { addressSlotProblem, PREFERRED_NOT_DETECTED, MANUAL_NOT_URL, MANUAL_IS_RELAY };
