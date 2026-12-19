package main

import (
	"reflect"
	"testing"

	"quietpulse/agent/internal/collector"
)

func TestParseResolveIPs(t *testing.T) {
	cases := []struct {
		in   string
		want []string
	}{
		{"", nil},
		{"   ", nil},
		{"104.16.1.1", []string{"104.16.1.1"}},
		{"[2606:4700::1]", []string{"2606:4700::1"}},
		{" 104.16.1.1 , [2606:4700::1] , 104.16.1.1 , , 172.67.1.2 ", []string{"104.16.1.1", "2606:4700::1", "172.67.1.2"}},
	}
	for _, tc := range cases {
		got := parseResolveIPs(tc.in)
		if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("parseResolveIPs(%q) = %#v, want %#v", tc.in, got, tc.want)
		}
	}
}

func TestAppendToRingBuffer(t *testing.T) {
	var ring []collector.SamplePoint
	for i := int64(1); i <= 5; i++ {
		ring = appendToRingBuffer(ring, collector.SamplePoint{Ts: i}, 3)
	}
	if len(ring) != 3 {
		t.Fatalf("len(ring) = %d, want 3", len(ring))
	}
	if ring[0].Ts != 3 || ring[1].Ts != 4 || ring[2].Ts != 5 {
		t.Errorf("ring timestamps = [%d, %d, %d], want [3, 4, 5]", ring[0].Ts, ring[1].Ts, ring[2].Ts)
	}
}
