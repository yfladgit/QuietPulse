package main

import (
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"quietpulse/agent/internal/collector"
)

func TestDrainReportsSplitsActualJSONAndKeepsUnconfirmedSuffix(t *testing.T) {
	samples := make([]collector.SamplePoint, 150)
	for i := range samples {
		samples[i] = collector.SamplePoint{Ts: int64(i + 1), NIC: strings.Repeat("网&", 160)}
	}
	payload := reportPayload{OSInfo: strings.Repeat("\"", 200), Samples: samples}
	var confirmed []collector.SamplePoint
	var unconfirmed []collector.SamplePoint
	calls := 0
	send := func(body []byte, sent int) (reportAck, error) {
		calls++
		if len(body) > 256*1024 {
			t.Fatalf("request is %d bytes", len(body))
		}
		var request reportPayload
		if err := json.Unmarshal(body, &request); err != nil {
			t.Fatal(err)
		}
		if len(request.Samples) != sent {
			t.Fatalf("sent count %d does not match payload size %d", sent, len(request.Samples))
		}
		if calls == 2 {
			unconfirmed = append(unconfirmed, request.Samples...)
			return reportAck{}, io.ErrUnexpectedEOF
		}
		if calls == 3 && !reflect.DeepEqual(request.Samples, unconfirmed) {
			t.Fatal("lost response did not retry the same queued prefix")
		}
		confirmed = append(confirmed, request.Samples...)
		return reportAck{OK: true, Acknowledged: len(request.Samples)}, nil
	}
	n, err := drainReports(payload, send)
	if err == nil || n <= 0 || n >= len(samples) {
		t.Fatalf("expected partial completion, got %d, %v", n, err)
	}
	payload.Samples = samples[n:]
	n, err = drainReports(payload, send)
	if err != nil || n != len(payload.Samples) || !reflect.DeepEqual(confirmed, samples) {
		t.Fatalf("retry did not confirm the complete queue: %d, %v", n, err)
	}
	n, err = drainReports(payload, func([]byte, int) (reportAck, error) { return reportAck{OK: true}, nil })
	if err == nil || n != 0 {
		t.Fatalf("unconfirmed success discarded %d samples: %v", n, err)
	}
}

func TestDrainReportsSendsOnlySuffixAfterPartialConfirmation(t *testing.T) {
	payload := reportPayload{RequestAck: true, SentAt: 100, Samples: []collector.SamplePoint{{Ts: 1}, {Ts: 2}, {Ts: 3}}}
	var batches [][]int64
	confirmed, err := drainReports(payload, func(body []byte, sent int) (reportAck, error) {
		var batch reportPayload
		if err := json.Unmarshal(body, &batch); err != nil {
			t.Fatal(err)
		}
		var timestamps []int64
		for _, point := range batch.Samples {
			timestamps = append(timestamps, point.Ts)
		}
		batches = append(batches, timestamps)
		if len(batches) == 1 {
			return reportAck{OK: true, Acknowledged: 2}, nil
		}
		return reportAck{}, io.ErrUnexpectedEOF
	})
	if err == nil || confirmed != 2 || !reflect.DeepEqual(batches, [][]int64{{1, 2, 3}, {3}}) {
		t.Fatalf("partial confirmation: batches=%v confirmed=%d error=%v", batches, confirmed, err)
	}
}

func TestLostLegacyResponseCanRecoverWithANewSampleQueued(t *testing.T) {
	payload := reportPayload{Samples: []collector.SamplePoint{{Ts: 1}, {Ts: 2}}}
	var first []byte
	calls := 0
	confirmed, err := drainReports(payload, func(body []byte, sent int) (reportAck, error) {
		calls++
		if calls == 1 {
			first = body
			// The previous response for point 1 was lost. Only point 2 is new.
			return decodeReportAck([]byte(`{"ok":true,"accepted":1}`), sent)
		}
		if !reflect.DeepEqual(body, first) {
			t.Fatal("legacy ambiguity should retry the exact batch")
		}
		return decodeReportAck([]byte(`{"ok":true,"accepted":0,"deduped":2}`), sent)
	})
	if err != nil || confirmed != 2 || calls != 2 {
		t.Fatalf("legacy retry: confirmed=%d calls=%d error=%v", confirmed, calls, err)
	}
}

func TestDecodeReportAckFallsBackForLegacyWorker(t *testing.T) {
	for _, body := range []string{
		`{"ok":true}`,
		`{"ok":true,"accepted":1}`,
		`{"ok":true,"accepted":1,"deduped":2}`,
		`{"ok":true,"accepted":3,"deduped":null}`,
		`{"ok":true,"accepted":null,"deduped":3}`,
		`{"ok":true,"accepted":3,"acknowledged":null}`,
		`{"ok":true,"accepted":3,"acknowledged":0}`,
		`{"ok":true,"acknowledged":4}`,
	} {
		ack, err := decodeReportAck([]byte(body), 3)
		if err == nil && ack.Acknowledged > 0 {
			t.Errorf("ambiguous acknowledgement released samples: %s", body)
		}
	}
	duplicate, err := decodeReportAck([]byte(`{"ok":true,"accepted":0,"deduped":3}`), 3)
	if err != nil || duplicate.Acknowledged != 3 {
		t.Fatalf("legacy duplicate response should release all three: %#v, %v", duplicate, err)
	}
	ack, err := decodeReportAck([]byte("{\"ok\":true,\"accepted\":3}"), 3)
	if err != nil || !ack.OK || ack.Acknowledged != 3 {
		t.Fatalf("legacy success was not acknowledged: %#v, %v", ack, err)
	}
	ack, err = decodeReportAck([]byte("{\"ok\":true,\"acknowledged\":2}"), 3)
	if err != nil || ack.Acknowledged != 2 {
		t.Fatalf("precise acknowledgement was not preserved: %#v, %v", ack, err)
	}
	ack, err = decodeReportAck([]byte("{\"ok\":false}"), 3)
	if err != nil || ack.OK || ack.Acknowledged != 0 {
		t.Fatalf("failed response was incorrectly acknowledged: %#v, %v", ack, err)
	}
}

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

func TestClockCorrectionKeepsTimestampOnlyRetriesIdentifiable(t *testing.T) {
	first := time.Unix(1800000000, 0)
	second := first.Add(time.Minute)
	ring := []collector.SamplePoint{
		{Ts: first.Unix(), BootID: "boot", UptimeSec: 60},
		{Ts: second.Unix(), BootID: "boot", UptimeSec: 0},
	}
	// A dropped ACK may be followed by a new clock offset. The second
	// point's only usable retry identity is its original timestamp.
	reanchorRingTimestamps(ring, []time.Time{first, second}, second.Add(time.Minute), 2*time.Minute)
	if ring[1].Ts != second.Unix() || ring[0].Ts >= ring[1].Ts {
		t.Fatalf("clock correction changed a timestamp-only retry or its order: %d, %d", ring[0].Ts, ring[1].Ts)
	}
}

func TestClockCalibratorAndRingReanchor(t *testing.T) {
	var cal clockCalibrator
	baseUTC := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)

	// 1. Non-2xx response must NEVER calibrate clock (anti-poisoning)
	fastLocal := baseUTC.Add(180 * time.Second)
	dateGMT := baseUTC.UTC().Format(http.TimeFormat)
	if updated, _ := cal.ObserveResponse(403, dateGMT, fastLocal, fastLocal.Add(50*time.Millisecond)); updated {
		t.Errorf("403 response must not calibrate clock")
	}
	if cal.Offset() != 0 {
		t.Errorf("offset after 403 = %s, want 0", cal.Offset())
	}

	// 2. Slow RTT (>5s) must be discarded
	if updated, _ := cal.ObserveResponse(200, dateGMT, fastLocal, fastLocal.Add(6*time.Second)); updated {
		t.Errorf("RTT > 5s response must not calibrate clock")
	}

	// 3. Healthy NTP node within ±3s deadband keeps offset=0
	nearLocal := baseUTC.Add(2 * time.Second)
	if updated, _ := cal.ObserveResponse(200, dateGMT, nearLocal, nearLocal.Add(100*time.Millisecond)); updated || cal.Offset() != 0 {
		t.Errorf("within deadband got updated=%v offset=%s, want false/0", updated, cal.Offset())
	}

	// 4. Fast VPS (+120s ahead of UTC) calibrates immediately on 2xx (standard GMT Date header)
	var fastCal clockCalibrator
	t0 := baseUTC.Add(120 * time.Second)
	t1 := t0.Add(200 * time.Millisecond)
	updated, delta := fastCal.ObserveResponse(200, dateGMT, t0, t1)
	if !updated || absDuration(delta+120*time.Second) > time.Second {
		t.Errorf("fast clock calibration got updated=%v delta=%s, want true/~-120s", updated, delta)
	}
	gotTs := fastCal.NowUnix(t1)
	if gotTs < baseUTC.Unix()-1 || gotTs > baseUTC.Unix()+1 {
		t.Errorf("NowUnix after fast calibration = %d, want ~%d", gotTs, baseUTC.Unix())
	}

	// 5. Slow VPS (-90s behind UTC) calibrates (including RFC1123 UTC fallback), then smooths via EMA for small drift <=30s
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
	if updated, _ := slowCal.ObserveResponse(200, dateGMT, s2, s3); !updated {
		t.Fatalf("expected EMA smoothing update")
	}
	if slowCal.Offset() <= firstOff || slowCal.Offset() >= 99*time.Second {
		t.Errorf("expected EMA offset between %s and 99s, got %s", firstOff, slowCal.Offset())
	}

	// 6. Host fixes NTP -> rawOffset drops inside ±3s deadband -> resets offset cleanly back to 0
	n0 := baseUTC.Add(500 * time.Millisecond)
	n1 := n0.Add(100 * time.Millisecond)
	if updated, _ := slowCal.ObserveResponse(200, dateGMT, n0, n1); !updated || slowCal.Offset() != 0 {
		t.Errorf("expected NTP recovery to reset offset to 0, got updated=%v offset=%s", updated, slowCal.Offset())
	}

	// 7. Offline ring timestamp re-anchoring preserves monotonic intervals & strict ascending order
	c0 := baseUTC.Add(120 * time.Second)
	c1 := c0.Add(60 * time.Second)
	c2 := c1.Add(60 * time.Second)
	ring := []collector.SamplePoint{
		{Ts: c0.Unix(), BootID: "boot", UptimeSec: 60},
		{Ts: c1.Unix(), BootID: "boot", UptimeSec: 120},
		{Ts: c2.Unix(), BootID: "boot", UptimeSec: 180},
	}
	reanchorRingTimestamps(ring, []time.Time{c0, c1, c2}, c2, -120*time.Second)
	if ring[0].Ts != baseUTC.Unix() || ring[1].Ts != baseUTC.Unix()+60 || ring[2].Ts != baseUTC.Unix()+120 {
		t.Errorf("reanchorRingTimestamps got [%d, %d, %d], want [%d, %d, %d]",
			ring[0].Ts, ring[1].Ts, ring[2].Ts, baseUTC.Unix(), baseUTC.Unix()+60, baseUTC.Unix()+120)
	}
}

func TestFormatVersionLineAndDrySampleJSON(t *testing.T) {
	if got := formatVersionLine("1.5.4", "linux", "amd64"); got != "qp-agent v1.5.4 (linux/amd64)" {
		t.Errorf("formatVersionLine = %q, want %q", got, "qp-agent v1.5.4 (linux/amd64)")
	}
	if got := formatVersionLine("v1.5.4", "freebsd", "arm64"); got != "qp-agent v1.5.4 (freebsd/arm64)" {
		t.Errorf("formatVersionLine with v prefix = %q, want %q", got, "qp-agent v1.5.4 (freebsd/arm64)")
	}

	meta := collector.HostMeta{
		OSInfo:     "Debian GNU/Linux 12",
		KernelInfo: "6.1.0",
		Arch:       "amd64",
		CPUCores:   4,
		CPUModel:   "AMD EPYC",
		VirtType:   "kvm",
	}
	sample := collector.SamplePoint{
		Ts:               1766700000,
		BootID:           "boot-1",
		UptimeSec:        3600,
		NIC:              "eth0",
		NICCountersValid: true,
		RxTotalBytes:     1024,
		TxTotalBytes:     2048,
	}
	raw, err := buildDrySampleJSON(meta, 2, sample, "v1.5.4")
	if err != nil {
		t.Fatalf("buildDrySampleJSON failed: %v", err)
	}
	text := string(raw)
	if strings.Contains(text, "token") || strings.Contains(text, "secret") {
		t.Errorf("dry-sample JSON must not contain credential keys: %s", text)
	}
	var decoded drySampleOutput
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("dry-sample output is not valid JSON: %v", err)
	}
	if decoded.AgentVersion != "1.5.4" || decoded.CPUCores != 2 || decoded.OSInfo != "Debian GNU/Linux 12" {
		t.Errorf("unexpected dry-sample metadata: %#v", decoded)
	}
	if decoded.Sample.NIC != "eth0" || decoded.Sample.RxTotalBytes != 1024 || !decoded.Sample.NICCountersValid {
		t.Errorf("unexpected dry-sample point: %#v", decoded.Sample)
	}
}

func TestReportPayloadIntervalSerialization(t *testing.T) {
	withInterval := reportPayload{
		AgentVersion:      "1.7.0",
		ReportIntervalSec: 120,
		RequestAck:        true,
		SentAt:            1766700000,
		Samples:           []collector.SamplePoint{{Ts: 1766700000}},
	}
	raw, err := json.Marshal(withInterval)
	if err != nil {
		t.Fatalf("marshal with interval failed: %v", err)
	}
	if !strings.Contains(string(raw), `"report_interval_sec":120`) {
		t.Fatalf("expected report_interval_sec:120 in payload JSON, got %s", string(raw))
	}

	withoutInterval := reportPayload{
		AgentVersion: "1.7.0",
		Samples:      []collector.SamplePoint{{Ts: 1766700000}},
	}
	rawZero, err := json.Marshal(withoutInterval)
	if err != nil {
		t.Fatalf("marshal zero interval failed: %v", err)
	}
	if strings.Contains(string(rawZero), "report_interval_sec") {
		t.Fatalf("expected report_interval_sec omitted when 0, got %s", string(rawZero))
	}
}
