// 内置会合区域：与 tailcat-host/derp-region.go 逐字等价的 6 个公共 DERP 节点，
// 抽成独立包供手机侧反向 Server 与桌面助手共用，避免两份节点表漂移。
//
// 区域内放多家节点，tailcat 的 magicsock 会在其中按实测延迟挑最低的一台作为会合点：
// 国内通常选中香港，海外选中当地那台。这样一份地址同时照顾两边，不需要给不同用户
// 下发不同节点。节点信息直接嵌进 tailcat 地址（自包含），手机端连一次官方地图都不碰。
package region

import "tailscale.com/tailcfg"

// builtinRegionID 只是进程内的标识：地址编码时会抹掉区域号，手机端按索引重建，
// 因此这个数不进地址、也不跟任何官方区域号冲突。
const builtinRegionID = 900

// BuiltinRegion 是一份内置的 DERP 区域。所有节点都是公开可达的 DERP 中继，
// DERPPort 固定 443（TLS 上跑 DERP 协议），填 IPv4 让客户端跳过 DNS 解析。
func BuiltinRegion() *tailcfg.DERPRegion {
	nodes := []*tailcfg.DERPNode{
		// 香港：国内就近会合的首选。
		{Name: "hk20b", RegionID: builtinRegionID, HostName: "derp20b.tailscale.com", IPv4: "103.6.84.152", DERPPort: 443},
		{Name: "hk20c", RegionID: builtinRegionID, HostName: "derp20c.tailscale.com", IPv4: "205.147.105.30", DERPPort: 443},
		{Name: "hk20d", RegionID: builtinRegionID, HostName: "derp20d.tailscale.com", IPv4: "205.147.105.78", DERPPort: 443},
		// 东京 / 旧金山 / 纽约：海外用户就近会合，也是香港不可达时的兜底。
		{Name: "tok", RegionID: builtinRegionID, HostName: "tc304a.ipn.dev", IPv4: "172.238.7.124", DERPPort: 443},
		{Name: "sfo", RegionID: builtinRegionID, HostName: "tc302a.ipn.dev", IPv4: "208.111.39.38", DERPPort: 443},
		{Name: "nyc", RegionID: builtinRegionID, HostName: "tc301a.ipn.dev", IPv4: "199.38.181.166", DERPPort: 443},
	}
	return &tailcfg.DERPRegion{
		RegionID:   builtinRegionID,
		RegionCode: "auto",
		RegionName: "Built-in auto",
		Nodes:      nodes,
	}
}
