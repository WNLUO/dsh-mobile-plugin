// QUIC 试点注册帧的 --header 解析：设备凭据要能原样带进注册帧，格式不对整条按参数错处理。
package main

import (
	"reflect"
	"testing"
)

func TestParsePilotHeaders(t *testing.T) {
	cases := []struct {
		name string
		in   []string
		want map[string]string
		ok   bool
	}{
		{name: "没给就不造 map", in: nil, want: nil, ok: true},
		{
			name: "凭据头原样保留",
			in:   []string{"x-dsh-device-credential: t1.123.abcd", "authorization: Bearer t1.123.abcd"},
			want: map[string]string{
				"x-dsh-device-credential": "t1.123.abcd",
				"authorization":           "Bearer t1.123.abcd",
			},
			ok: true,
		},
		{
			name: "冒号只切第一处",
			in:   []string{"authorization: Bearer a:b:c"},
			want: map[string]string{"authorization": "Bearer a:b:c"},
			ok:   true,
		},
		{name: "缺冒号", in: []string{"x-dsh-device-credential"}, want: nil, ok: false},
		{name: "空名字", in: []string{": value"}, want: nil, ok: false},
		{name: "空值", in: []string{"x-dsh-device-credential:   "}, want: nil, ok: false},
		{name: "名字不是 token", in: []string{"x-dsh device: v"}, want: nil, ok: false},
		{name: "值带换行", in: []string{"authorization: Bearer\r\nX: y"}, want: nil, ok: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := parsePilotHeaders(tc.in)
			if ok != tc.ok {
				t.Fatalf("ok = %v, want %v", ok, tc.ok)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("headers = %#v, want %#v", got, tc.want)
			}
		})
	}
}
