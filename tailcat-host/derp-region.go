// 内置会合区域：新节点不再去官方 tailcat.dev 拉地图（国内常拉不到）。
//
// 区域内放多家节点，tailcat 的 magicsock 会在其中按实测延迟挑最低的一台作为会合点：
// 国内通常选中香港，海外选中当地那台。这样一份地址同时照顾两边，不需要给不同用户
// 下发不同节点。节点信息直接嵌进 tailcat 地址（自包含），手机端连一次官方地图都不碰。
//
// 只对「首次启动、状态里还没有区域」的节点生效：换区域会改变地址字符串，而已配对的
// 手机把地址持久化在会话里、不会自动重新报名，强行替换会让老设备连不上。老节点维持
// 原状是刻意的取舍，代价是它们要重置隧道状态才能用上这批节点。
package main

import (
	"dshmobile.local/tailcat-host/region"

	"tailscale.com/tailcfg"
)

// builtinRegionID 只是进程内的标识：地址编码时会抹掉区域号，手机端按索引重建，
// 因此这个数不进地址、也不跟任何官方区域号冲突。
const builtinRegionID = 900

// builtinRegion 转发到共享的 region 包，保持桌面助手现有行为逐字不变。
func builtinRegion() *tailcfg.DERPRegion {
	return region.BuiltinRegion()
}

// regionForSpec 决定一个节点实际用哪个区域：调用方明确给了就用它的（老状态、
// 测试桩都走这条），没给才用内置区域。tailcat 在 Region 为 nil 时会去拉官方地图，
// 这一步在国内经常超时导致节点起不来，内置的这份把整段网络请求省掉。
func regionForSpec(spec Spec) *tailcfg.DERPRegion {
	if spec.Region != nil {
		return spec.Region
	}
	return builtinRegion()
}
