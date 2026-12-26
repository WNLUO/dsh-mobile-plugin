// 共享内置区域的守卫：6 个公共 DERP 节点与桌面助手原表逐字一致。
package region

import (
	"strings"
	"testing"
)

func TestBuiltinRegionSixPublicNodes(t *testing.T) {
	reg := BuiltinRegion()
	if reg.RegionID != 900 || reg.RegionCode != "auto" || reg.RegionName != "Built-in auto" {
		t.Fatalf("区域头不对：%+v", reg)
	}
	want := []string{
		"derp20b.tailscale.com", "derp20c.tailscale.com", "derp20d.tailscale.com",
		"tc304a.ipn.dev", "tc302a.ipn.dev", "tc301a.ipn.dev",
	}
	if len(reg.Nodes) != len(want) {
		t.Fatalf("节点数应为 %d，实际 %d", len(want), len(reg.Nodes))
	}
	for i, n := range reg.Nodes {
		if n.Name != []string{"hk20b", "hk20c", "hk20d", "tok", "sfo", "nyc"}[i] ||
			n.HostName != want[i] || n.DERPPort != 443 || n.IPv4 == "" || n.RegionID != reg.RegionID || n.STUNOnly {
			t.Fatalf("第 %d 个节点与原表不一致：%+v", i, n)
		}
		if !strings.Contains(n.IPv4, ".") {
			t.Fatalf("节点 %q 的 IPv4 不对：%q", n.HostName, n.IPv4)
		}
	}
}
