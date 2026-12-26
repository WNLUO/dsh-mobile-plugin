// 反向探活状态变化判据的定向守卫：只有现场真的变了才补发 reverseStatus。

package main

import (
	"testing"

	"dshmobile.local/tailcat-host/reverse"
)

func TestReverseStatusChanged(t *testing.T) {
	base := reverse.Status{State: "connected", Path: "relay", Relay: "900", Epoch: "e1", Sessions: 2, Streams: 1}
	if reverseStatusChanged(base, base) {
		t.Fatal("相同现场不应上报")
	}
	cases := []struct {
		name string
		edit func(*reverse.Status)
	}{
		{"state", func(s *reverse.Status) { s.State = "retrying" }},
		{"path", func(s *reverse.Status) { s.Path = "direct" }},
		{"relay", func(s *reverse.Status) { s.Relay = "tok" }},
		{"error", func(s *reverse.Status) { s.Error = "reverse-dial-failed" }},
		{"epoch", func(s *reverse.Status) { s.Epoch = "e2" }},
		{"sessions", func(s *reverse.Status) { s.Sessions = 1 }},
		{"streams", func(s *reverse.Status) { s.Streams = 2 }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			next := base
			tc.edit(&next)
			if !reverseStatusChanged(base, next) {
				t.Fatalf("%s 变化应触发 reverseStatus", tc.name)
			}
		})
	}
}
