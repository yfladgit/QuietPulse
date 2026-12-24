package main

import (
	"reflect"
	"testing"
	"time"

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

func TestComputeShortConnTimeoutsReservesDNSFallbackBudget(t *testing.T) {
	for _, count := range []int{0, 1, 2, 3, 4, 5, 8} {
		perDial, clientTimeout, maxProbes := computeShortConnTimeouts(count)
		if clientTimeout >= 30*time.Second {
			t.Errorf("count=%d clientTimeout=%s exceeds 30s minimum report interval", count, clientTimeout)
		}
		if count > 0 {
			worstProbeBudget := time.Duration(maxProbes) * perDial
			remainingForFallback := clientTimeout - worstProbeBudget
			if remainingForFallback < 10*time.Second {
				t.Errorf("count=%d remaining DNS fallback budget=%s < 10s (clientTimeout=%s, probes=%d*%s)",
					count, remainingForFallback, clientTimeout, maxProbes, perDial)
			}
		}
	}
}

func TestSelectProbeCandidatesRotatesLargePools(t *testing.T) {
	pool := []string{"1.1.1.1", "1.0.0.1", "104.16.1.1", "104.16.1.2", "172.67.1.1", "172.67.1.2"}
	r0 := selectProbeCandidates(pool, 4, 0)
	r1 := selectProbeCandidates(pool, 4, 1)
	want0 := []string{"1.1.1.1", "1.0.0.1", "104.16.1.1", "104.16.1.2"}
	want1 := []string{"172.67.1.1", "172.67.1.2", "1.1.1.1", "1.0.0.1"}
	if !reflect.DeepEqual(r0, want0) {
		t.Errorf("round 0 = %#v, want %#v", r0, want0)
	}
	if !reflect.DeepEqual(r1, want1) {
		t.Errorf("round 1 = %#v, want %#v", r1, want1)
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

func TestIPFamilySelectionAndFiltering(t *testing.T) {
	if got := selectDialNetwork("tcp", "auto"); got != "tcp" {
		t.Errorf("auto dial network = %q, want tcp", got)
	}
	if got := selectDialNetwork("tcp", "v4"); got != "tcp4" {
		t.Errorf("v4 dial network = %q, want tcp4", got)
	}
	if got := selectDialNetwork("tcp", "ipv6"); got != "tcp6" {
		t.Errorf("ipv6 dial network = %q, want tcp6", got)
	}

	pool := []string{"104.16.1.1", "2606:4700::1", "172.67.1.2"}
	v4 := filterCandidatesByIPFamily(pool, "v4")
	wantV4 := []string{"104.16.1.1", "172.67.1.2"}
	if !reflect.DeepEqual(v4, wantV4) {
		t.Errorf("v4 candidates = %#v, want %#v", v4, wantV4)
	}
	v6 := filterCandidatesByIPFamily(pool, "v6")
	wantV6 := []string{"2606:4700::1"}
	if !reflect.DeepEqual(v6, wantV6) {
		t.Errorf("v6 candidates = %#v, want %#v", v6, wantV6)
	}
}

func TestEnvBoolOrDefault(t *testing.T) {
	t.Setenv("QP_TEST_BOOL_ON", "1")
	t.Setenv("QP_TEST_BOOL_OFF", "false")
	t.Setenv("QP_TEST_BOOL_EMPTY", "")
	if !envBoolOrDefault("QP_TEST_BOOL_ON", false) {
		t.Errorf("expected QP_TEST_BOOL_ON=1 to be true")
	}
	if envBoolOrDefault("QP_TEST_BOOL_OFF", true) {
		t.Errorf("expected QP_TEST_BOOL_OFF=false to be false")
	}
	if !envBoolOrDefault("QP_TEST_BOOL_EMPTY", true) {
		t.Errorf("expected fallback true when unset/empty")
	}
}

func TestShouldCollectShutdownSample(t *testing.T) {
	t0 := time.Unix(1700000000, 0)
	if shouldCollectShutdownSample(time.Time{}, t0) {
		t.Errorf("expected zero lastCollectAt to return false")
	}
	if shouldCollectShutdownSample(t0, t0.Add(1500*time.Millisecond)) {
		t.Errorf("expected <2s gap to skip noisy shutdown sample")
	}
	if !shouldCollectShutdownSample(t0, t0.Add(2*time.Second)) {
		t.Errorf("expected >=2s gap to capture final pre-shutdown delta")
	}
}

func TestClockCalibratorAndRingReanchor(t *testing.T) {
	var cal clockCalibrator
	baseUTC := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)

	// 1. Non-2xx response must NEVER calibrate clock (anti-poisoning)
	fastLocal := baseUTC.Add(180 * time.Second)
	if updated, _ := cal.ObserveResponse(403, baseUTC.Format(time.RFC1123), fastLocal, fastLocal.Add(50*time.Millisecond)); updated {
		t.Errorf("403 response must not calibrate clock")
	}
	if cal.Offset() != 0 {
		t.Errorf("offset after 403 = %s, want 0", cal.Offset())
	}

	// 2. Slow RTT (>5s) must be discarded
	if updated, _ := cal.ObserveResponse(200, baseUTC.Format(time.RFC1123), fastLocal, fastLocal.Add(6*time.Second)); updated {
		t.Errorf("RTT > 5s response must not calibrate clock")
	}

	// 3. Healthy NTP node within ±3s deadband keeps offset=0
	nearLocal := baseUTC.Add(2 * time.Second)
	if updated, _ := cal.ObserveResponse(200, baseUTC.Format(time.RFC1123), nearLocal, nearLocal.Add(100*time.Millisecond)); updated || cal.Offset() != 0 {
		t.Errorf("within deadband got updated=%v offset=%s, want false/0", updated, cal.Offset())
	}

	// 4. Fast VPS (+120s ahead of UTC) calibrates immediately on 2xx
	var fastCal clockCalibrator
	t0 := baseUTC.Add(120 * time.Second)
	t1 := t0.Add(200 * time.Millisecond)
	updated, delta := fastCal.ObserveResponse(200, baseUTC.Format(time.RFC1123), t0, t1)
	if !updated || absDuration(delta+120*time.Second) > time.Second {
		t.Errorf("fast clock calibration got updated=%v delta=%s, want true/~-120s", updated, delta)
	}
	gotTs := fastCal.NowUnix(t1)
	if gotTs < baseUTC.Unix()-1 || gotTs > baseUTC.Unix()+1 {
		t.Errorf("NowUnix after fast calibration = %d, want ~%d", gotTs, baseUTC.Unix())
	}

	// 5. Slow VPS (-90s behind UTC) calibrates, then smooths via EMA for small drift <=30s
	var slowCal clockCalibrator
	s0 := baseUTC.Add(-90 * time.Second)
	s1 := s0.Add(100 * time.Millisecond)
	if updated, _ := slowCal.ObserveResponse(200, baseUTC.Format(time.RFC1123), s0, s1); !updated {
		t.Fatalf("expected initial slow clock calibration to update")
	}
	firstOff := slowCal.Offset()
	// Second tick sees +100s raw offset (+10s change <= 30s) -> EMA moves halfway (~+95s)
	s2 := baseUTC.Add(-100 * time.Second)
	s3 := s2.Add(100 * time.Millisecond)
	if updated, _ := slowCal.ObserveResponse(200, baseUTC.Format(time.RFC1123), s2, s3); !updated {
		t.Fatalf("expected EMA smoothing update")
	}
	if slowCal.Offset() <= firstOff || slowCal.Offset() >= 99*time.Second {
		t.Errorf("expected EMA offset between %s and 99s, got %s", firstOff, slowCal.Offset())
	}

	// 6. Host fixes NTP -> rawOffset drops inside ±3s deadband -> resets offset cleanly back to 0
	n0 := baseUTC.Add(500 * time.Millisecond)
	n1 := n0.Add(100 * time.Millisecond)
	if updated, _ := slowCal.ObserveResponse(200, baseUTC.Format(time.RFC1123), n0, n1); !updated || slowCal.Offset() != 0 {
		t.Errorf("expected NTP recovery to reset offset to 0, got updated=%v offset=%s", updated, slowCal.Offset())
	}

	// 7. Offline ring timestamp re-anchoring preserves monotonic intervals & strict ascending order
	c0 := baseUTC.Add(120 * time.Second)
	c1 := c0.Add(60 * time.Second)
	c2 := c1.Add(60 * time.Second)
	ring := []collector.SamplePoint{
		{Ts: c0.Unix()},
		{Ts: c1.Unix()},
		{Ts: c2.Unix()},
	}
	reanchorRingTimestamps(ring, []time.Time{c0, c1, c2}, c2, -120*time.Second)
	if ring[0].Ts != baseUTC.Unix() || ring[1].Ts != baseUTC.Unix()+60 || ring[2].Ts != baseUTC.Unix()+120 {
		t.Errorf("reanchorRingTimestamps got [%d, %d, %d], want [%d, %d, %d]",
			ring[0].Ts, ring[1].Ts, ring[2].Ts, baseUTC.Unix(), baseUTC.Unix()+60, baseUTC.Unix()+120)
	}
}


