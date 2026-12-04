// 内置会合区域的守卫：结构、地址自包含、以及「只对新节点生效」的边界。
package main

import (
	"strings"
	"testing"

	"github.com/tailscale/tailcat"
	"tailscale.com/tailcfg"
)

// 内置区域必须非空、区域号有效、且带齐国内与海外节点。
// 这片守卫同时挡住把节点删到只剩一台——那样海外用户和香港不通时就没有兜底了。
func TestBuiltinRegionShape(t *testing.T) {
	reg := builtinRegion()
	if reg.RegionID == 0 {
		t.Fatal("内置区域号不能是 0，否则 tailcat 启动会拒绝")
	}
	if len(reg.Nodes) < 2 {
		t.Fatalf("内置区域至少要两台节点做互为兜底，实际 %d", len(reg.Nodes))
	}
	seen := map[string]bool{}
	hasHK, hasOverseas := false, false
	for _, n := range reg.Nodes {
		if n.HostName == "" || n.DERPPort != 443 {
			t.Fatalf("节点 %q 缺主机名或 DERP 端口不是 443", n.HostName)
		}
		if n.STUNOnly {
			t.Fatalf("节点 %q 是纯 STUN，嵌进地址会被丢掉", n.HostName)
		}
		if seen[n.HostName] {
			t.Fatalf("节点 %q 重复", n.HostName)
		}
		seen[n.HostName] = true
		if strings.HasSuffix(n.HostName, "tailscale.com") {
			hasHK = true
		}
		if strings.HasSuffix(n.HostName, ".ipn.dev") {
			hasOverseas = true
		}
	}
	if !hasHK || !hasOverseas {
		t.Fatal("内置区域要同时有香港(tailscale.com)与海外(ipn.dev)节点，国内才走香港、海外走本地")
	}
}

// 地址是自包含的：手机端解出来必须拿到全部节点，一个都不丢。
// 这条钉住「手机端不用去拉官方地图」——一旦节点在编码里被裁掉，国内就又回到绕东京。
func TestBuiltinRegionSurvivesAddressRoundTrip(t *testing.T) {
	addr := (&tailcat.ConnInfo{Region: []*tailcfg.DERPRegion{builtinRegion()}}).Addr()
	got, err := tailcat.ParseAddr(addr)
	if err != nil {
		t.Fatalf("解地址失败：%v", err)
	}
	if len(got.Region) != 1 {
		t.Fatalf("地址里应有 1 个区域，实际 %d", len(got.Region))
	}
	want := map[string]bool{}
	for _, n := range builtinRegion().Nodes {
		want[n.HostName] = true
	}
	for _, n := range got.Region[0].Nodes {
		delete(want, n.HostName)
		if n.DERPPort != 443 {
			t.Fatalf("节点 %q 解出来的端口不是 443：%d", n.HostName, n.DERPPort)
		}
	}
	if len(want) != 0 {
		t.Fatalf("有节点没进地址：%v", want)
	}
}

// 区域选择只对「没指定区域」生效：老状态里存着的区域必须原样用，
// 否则换区域会改变地址字符串，已持久化旧地址的手机会连不上。
func TestRegionForSpecKeepsExplicitRegion(t *testing.T) {
	custom := &tailcfg.DERPRegion{RegionID: 304, RegionCode: "tok"}
	if got := regionForSpec(Spec{Region: custom}); got != custom {
		t.Fatal("显式指定的区域必须原样返回，不能替换成内置")
	}
	got := regionForSpec(Spec{})
	if got == nil || got.RegionID != builtinRegionID {
		t.Fatal("没指定区域时才用内置区域")
	}
}
