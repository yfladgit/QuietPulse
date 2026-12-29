package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"quietpulse/agent/internal/collector"
)

var agentVersion = "1.7.0"

type drySampleOutput struct {
	AgentVersion string                `json:"agent_version"`
	OSInfo       string                `json:"os_info,omitempty"`
	KernelInfo   string                `json:"kernel_info,omitempty"`
	Arch         string                `json:"arch,omitempty"`
	CPUCores     int                   `json:"cpu_cores,omitempty"`
	CPUModel     string                `json:"cpu_model,omitempty"`
	VirtType     string                `json:"virt_type,omitempty"`
	Sample       collector.SamplePoint `json:"sample"`
}

func formatVersionLine(ver, goos, goarch string) string {
	return fmt.Sprintf("qp-agent v%s (%s/%s)", strings.TrimPrefix(strings.TrimSpace(ver), "v"), goos, goarch)
}

func buildDrySampleJSON(meta collector.HostMeta, effectiveCores int, sample collector.SamplePoint, ver string) ([]byte, error) {
	out := drySampleOutput{
		AgentVersion: strings.TrimPrefix(strings.TrimSpace(ver), "v"),
		OSInfo:       meta.OSInfo,
		KernelInfo:   meta.KernelInfo,
		Arch:         meta.Arch,
		CPUCores:     effectiveCores,
		CPUModel:     meta.CPUModel,
		VirtType:     meta.VirtType,
		Sample:       sample,
	}
	return json.MarshalIndent(out, "", "  ")
}

type reportPayload struct {
	OSInfo            string                  `json:"os_info,omitempty"`
	KernelInfo        string                  `json:"kernel_info,omitempty"`
	Arch              string                  `json:"arch,omitempty"`
	CPUCores          int                     `json:"cpu_cores,omitempty"`
	CPUModel          string                  `json:"cpu_model,omitempty"`
	VirtType          string                  `json:"virt_type,omitempty"`
	AgentVersion      string                  `json:"agent_version,omitempty"`
	ReportIntervalSec int                     `json:"report_interval_sec,omitempty"`
	RequestAck        bool                    `json:"request_ack"`
	SentAt            int64                   `json:"sent_at"`
	Samples           []collector.SamplePoint `json:"samples"`
}

const (
	maxReportBytes   = 256 * 1024
	maxReportSamples = 180
)

type reportAck struct {
	OK           bool `json:"ok"`
	Acknowledged int  `json:"acknowledged"`
}

var errLegacyPartial = errors.New("legacy report count does not identify a confirmed prefix")

func decodeReportAck(body []byte, sent int) (reportAck, error) {
	var raw struct {
		OK           bool            `json:"ok"`
		Acknowledged json.RawMessage `json:"acknowledged"`
		Accepted     *int            `json:"accepted"`
		Deduped      json.RawMessage `json:"deduped"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return reportAck{}, err
	}
	ack := reportAck{OK: raw.OK}
	if !raw.OK {
		return ack, nil
	}
	if raw.Acknowledged != nil {
		if err := json.Unmarshal(raw.Acknowledged, &ack.Acknowledged); err != nil {
			return reportAck{}, err
		}
	} else if raw.Accepted != nil {
		var deduped int
		if raw.Deduped != nil {
			if string(raw.Deduped) == "null" || json.Unmarshal(raw.Deduped, &deduped) != nil {
				return reportAck{}, errors.New("invalid legacy duplicate count")
			}
		}
		switch {
		case *raw.Accepted == sent && deduped == 0, *raw.Accepted == 0 && deduped == sent:
			ack.Acknowledged = sent
		case *raw.Accepted > 0 && *raw.Accepted < sent:
			return reportAck{}, errLegacyPartial
		}
	}
	if ack.Acknowledged < 1 || ack.Acknowledged > sent {
		return reportAck{}, fmt.Errorf("missing or invalid confirmed prefix for %d samples", sent)
	}
	return ack, nil
}

func drainReports(payload reportPayload, send func([]byte, int) (reportAck, error)) (int, error) {
	samples := payload.Samples
	confirmed := 0
	for confirmed < len(samples) {
		low, high := 1, min(maxReportSamples, len(samples)-confirmed)
		var body []byte
		var count int
		for low <= high {
			mid := (low + high) / 2
			payload.Samples = samples[confirmed : confirmed+mid]
			encoded, err := json.Marshal(payload)
			if err != nil {
				return confirmed, err
			}
			if len(encoded) > maxReportBytes {
				high = mid - 1
			} else {
				body, count = encoded, mid
				low = mid + 1
			}
		}
		if count == 0 {
			return confirmed, fmt.Errorf("one sample exceeds the %d-byte request limit", maxReportBytes)
		}
		ack, err := send(body, count)
		if errors.Is(err, errLegacyPartial) {
			// A lost reply followed by a new sample can yield a mixed legacy count
			// on every tick. Retry this exact batch once before accepting more data.
			ack, err = send(body, count)
		}
		if err != nil {
			return confirmed, err
		}
		if !ack.OK || ack.Acknowledged < 1 || ack.Acknowledged > count {
			return confirmed, fmt.Errorf("invalid acknowledgement for %d samples: %d", count, ack.Acknowledged)
		}
		confirmed += ack.Acknowledged
	}
	return confirmed, nil
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envIntOrDefault(key string, fallback int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return fallback
}

func envBoolOrDefault(key string, fallback bool) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}

func normalizeIPFamily(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "v4", "4", "ipv4", "tcp4":
		return "v4"
	case "v6", "6", "ipv6", "tcp6":
		return "v6"
	default:
		return "auto"
	}
}

func selectDialNetwork(defaultNetwork, ipFamily string) string {
	switch normalizeIPFamily(ipFamily) {
	case "v4":
		return "tcp4"
	case "v6":
		return "tcp6"
	default:
		return defaultNetwork
	}
}

func filterCandidatesByIPFamily(candidates []string, ipFamily string) []string {
	fam := normalizeIPFamily(ipFamily)
	if fam == "auto" || len(candidates) == 0 {
		return candidates
	}
	var out []string
	for _, c := range candidates {
		ip := net.ParseIP(c)
		if ip == nil {
			out = append(out, c)
			continue
		}
		isV4 := ip.To4() != nil
		if (fam == "v4" && isV4) || (fam == "v6" && !isV4) {
			out = append(out, c)
		}
	}
	return out
}

func parseResolveIPs(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	seen := make(map[string]bool)
	var out []string
	for _, part := range strings.Split(raw, ",") {
		ip := strings.TrimSpace(part)
		ip = strings.Trim(ip, "[]")
		ip = strings.TrimSpace(ip)
		if ip == "" || seen[ip] {
			continue
		}
		seen[ip] = true
		out = append(out, ip)
	}
	return out
}

const (
	clockMaxRTT        = 5 * time.Second
	clockDeadband      = 3 * time.Second
	clockReanchorDelta = 30 * time.Second
)

type clockCalibrator struct {
	offset     time.Duration
	calibrated bool
}

func absDuration(d time.Duration) time.Duration {
	if d < 0 {
		return -d
	}
	return d
}

func (c *clockCalibrator) Offset() time.Duration {
	return c.offset
}

func (c *clockCalibrator) NowUnix(localNow time.Time) int64 {
	return localNow.Add(c.offset).Unix()
}

// ObserveResponse calibrates local reporting timestamps using the authenticated Worker's HTTP Date header.
// Only trusts 2xx responses with RTT <= 5s; applies a ±3s deadband so healthy NTP nodes never jitter.
func (c *clockCalibrator) ObserveResponse(statusCode int, dateHeader string, t0, t1 time.Time) (updated bool, delta time.Duration) {
	if statusCode < 200 || statusCode >= 300 {
		return false, 0
	}
	rtt := t1.Sub(t0)
	if rtt < 0 || rtt > clockMaxRTT {
		return false, 0
	}
	dateHeader = strings.TrimSpace(dateHeader)
	if dateHeader == "" {
		return false, 0
	}
	serverDate, err := http.ParseTime(dateHeader)
	if err != nil {
		serverDate, err = time.Parse(time.RFC1123, dateHeader)
		if err != nil {
			return false, 0
		}
	}
	rawOffset := serverDate.Add(rtt / 2).Sub(t1)
	prev := c.offset

	if absDuration(rawOffset) < clockDeadband {
		c.calibrated = true
		if prev == 0 {
			return false, 0
		}
		c.offset = 0
		return true, -prev
	}

	if !c.calibrated || absDuration(rawOffset-prev) > clockReanchorDelta {
		c.offset = rawOffset
	} else {
		c.offset = prev + (rawOffset-prev)/2
	}
	c.calibrated = true
	return c.offset != prev, c.offset - prev
}

func appendToRingBuffer(ring []collector.SamplePoint, pt collector.SamplePoint, maxBuf int) []collector.SamplePoint {
	ring = append(ring, pt)
	if maxBuf > 0 && len(ring) > maxBuf {
		ring = ring[len(ring)-maxBuf:]
	}
	return ring
}

func appendTimeToRing(ring []time.Time, ts time.Time, maxBuf int) []time.Time {
	ring = append(ring, ts)
	if maxBuf > 0 && len(ring) > maxBuf {
		ring = ring[len(ring)-maxBuf:]
	}
	return ring
}

// reanchorRingTimestamps recalculates buffered offline sample timestamps from monotonic capture times
// after clock calibration while strictly preserving ascending timestamp order.
func reanchorRingTimestamps(ring []collector.SamplePoint, captureTimes []time.Time, now time.Time, offset time.Duration) {
	if len(ring) == 0 || len(ring) != len(captureTimes) {
		return
	}
	// A timestamp-only point may already have committed before a lost ACK.
	// Keep the original ordering and timestamps together until it is confirmed.
	for i := range ring {
		if ring[i].BootID == "" || ring[i].UptimeSec == 0 {
			return
		}
	}
	anchoredNow := now.Add(offset)
	for i := range ring {
		age := now.Sub(captureTimes[i])
		if age < 0 {
			age = 0
		}
		ts := anchoredNow.Add(-age).Unix()
		if i > 0 && ts <= ring[i-1].Ts {
			ts = ring[i-1].Ts + 1
		}
		ring[i].Ts = ts
	}
}

const maxPreferredDialProbes = 4

func computeShortConnTimeouts(candidateCount int) (perDial time.Duration, clientTimeout time.Duration, maxProbes int) {
	if candidateCount <= 0 {
		return 6 * time.Second, 14 * time.Second, 0
	}
	if candidateCount == 1 {
		return 5 * time.Second, 16 * time.Second, 1
	}
	probes := candidateCount
	if probes > maxPreferredDialProbes {
		probes = maxPreferredDialProbes
	}
	perDial = 3 * time.Second
	// Guarantee at least 12s remaining budget for default DNS fallback + TLS handshake + POST
	// while keeping worst-case request latency strictly below the 30s minimum report interval.
	clientTimeout = time.Duration(probes)*perDial + 12*time.Second
	return perDial, clientTimeout, probes
}

func selectProbeCandidates(candidates []string, maxProbes int, round uint64) []string {
	if maxProbes <= 0 || len(candidates) == 0 {
		return nil
	}
	if len(candidates) <= maxProbes {
		return candidates
	}
	start := int((round * uint64(maxProbes)) % uint64(len(candidates)))
	out := make([]string, 0, maxProbes)
	for i := 0; i < maxProbes; i++ {
		out = append(out, candidates[(start+i)%len(candidates)])
	}
	return out
}

func buildShortConnClient(resolveIPRaw, ipFamilyRaw string) *http.Client {
	ipFamily := normalizeIPFamily(ipFamilyRaw)
	candidates := filterCandidatesByIPFamily(parseResolveIPs(resolveIPRaw), ipFamily)
	perDialTimeout, clientTimeout, maxProbes := computeShortConnTimeouts(len(candidates))

	dialer := &net.Dialer{
		Timeout:   perDialTimeout,
		KeepAlive: -1, // Disable TCP keep-alive probes
	}
	fallbackDialer := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: -1,
	}
	var dialRound atomic.Uint64

	transport := &http.Transport{
		// CRITICAL: Disable HTTP keep-alive connection pooling so each 60s report
		// opens a clean short TCP/TLS connection and closes immediately after POST.
		DisableKeepAlives:     true,
		Proxy:                 http.ProxyFromEnvironment,
		TLSHandshakeTimeout:   8 * time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
		},
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			dialNet := selectDialNetwork(network, ipFamily)
			if len(candidates) == 0 {
				return dialer.DialContext(ctx, dialNet, addr)
			}
			_, port, err := net.SplitHostPort(addr)
			if err != nil {
				return fallbackDialer.DialContext(ctx, dialNet, addr)
			}
			round := dialRound.Add(1) - 1
			for _, ip := range selectProbeCandidates(candidates, maxProbes, round) {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				target := net.JoinHostPort(ip, port)
				attemptCtx, cancel := context.WithTimeout(ctx, perDialTimeout)
				conn, dialErr := dialer.DialContext(attemptCtx, dialNet, target)
				cancel()
				if dialErr == nil {
					return conn, nil
				}
			}
			// All preferred edge IPs failed -> fall back gracefully to default DNS resolution
			return fallbackDialer.DialContext(ctx, dialNet, addr)
		},
	}

	return &http.Client{
		Transport: transport,
		Timeout:   clientTimeout,
	}
}

func main() {
	var (
		showVersion    = flag.Bool("version", false, "Print agent version and platform, then exit")
		drySample      = flag.Bool("dry-sample", false, "Collect one read-only local sample, print JSON to stdout without network I/O, and exit")
		endpoint       = flag.String("endpoint", envOrDefault("QP_ENDPOINT", ""), "QuietPulse Worker report URL (e.g. https://pulse.example.com/api/v1/report)")
		token          = flag.String("token", envOrDefault("QP_TOKEN", ""), "Per-server isolated Bearer token")
		intervalStr    = flag.String("interval", envOrDefault("QP_INTERVAL", "60s"), "Sampling & reporting interval (min 30s)")
		bufferPoints   = flag.Int("buffer-points", envIntOrDefault("QP_BUFFER_POINTS", 120), "Max in-memory buffered samples during network outage (default 120 = 2h at 60s)")
		iface          = flag.String("iface", envOrDefault("QP_IFACE", ""), "Optional comma-separated NIC names (empty = auto-exclude virtual NICs)")
		diskPath       = flag.String("disk-path", envOrDefault("QP_DISK_PATH", "/"), "Filesystem mount path to monitor")
		resolveIP      = flag.String("resolve-ip", envOrDefault("QP_RESOLVE_IP", ""), "Optional comma-separated Cloudflare edge IP overrides (IPv4/IPv6) with automatic DNS fallback")
		cfAccessID     = flag.String("cf-access-id", envOrDefault("QP_CF_ACCESS_CLIENT_ID", ""), "Optional Cloudflare Access Service Token Client ID")
		cfAccessSecret = flag.String("cf-access-secret", envOrDefault("QP_CF_ACCESS_CLIENT_SECRET", ""), "Optional Cloudflare Access Service Token Client Secret")
		ipFamily       = flag.String("ip-family", envOrDefault("QP_IP_FAMILY", "auto"), "Outbound IP stack preference: auto, v4, or v6")
		cgroupCPU      = flag.Bool("cgroup-cpu", envBoolOrDefault("QP_CGROUP_CPU", false), "Account CPU/memory usage from container cgroup v2/v1 instead of host /proc")
		cgroupScope    = flag.String("cgroup-scope", envOrDefault("QP_CGROUP_SCOPE", "container"), "Cgroup scope when --cgroup-cpu is enabled: container or self")
		noPing         = flag.Bool("no-ping", true, "Strictly disable active ICMP/TCP latency probing (always enforced)")
	)
	flag.Parse()
	_ = noPing // QuietPulse never includes active ping probing by architectural redline

	if *showVersion {
		fmt.Println(formatVersionLine(agentVersion, runtime.GOOS, runtime.GOARCH))
		return
	}

	if *drySample {
		meta := collector.ReadHostMeta()
		col := collector.NewWithConfig(*diskPath, *iface, *cgroupCPU, *cgroupScope)
		pt := col.Collect()
		pt.Ts = time.Now().Unix()
		out, err := buildDrySampleJSON(meta, col.EffectiveCPUCores(meta.CPUCores), pt, agentVersion)
		if err != nil {
			log.Fatalf("[qp-agent] dry-sample failed: %v", err)
		}
		fmt.Println(string(out))
		return
	}

	if strings.TrimSpace(*endpoint) == "" || strings.TrimSpace(*token) == "" {
		log.Fatal("[qp-agent] --endpoint (QP_ENDPOINT) and --token (QP_TOKEN) are required")
	}

	interval, err := time.ParseDuration(*intervalStr)
	if err != nil || interval < 30*time.Second {
		interval = 60 * time.Second
	}
	maxBuf := *bufferPoints
	if maxBuf < 10 {
		maxBuf = 10
	} else if maxBuf > maxReportSamples {
		maxBuf = maxReportSamples
	}

	family := normalizeIPFamily(*ipFamily)
	accessID := strings.TrimSpace(*cfAccessID)
	accessSecret := strings.TrimSpace(*cfAccessSecret)
	hasCFAccess := accessID != "" && accessSecret != ""

	meta := collector.ReadHostMeta()
	col := collector.NewWithConfig(*diskPath, *iface, *cgroupCPU, *cgroupScope)
	client := buildShortConnClient(strings.TrimSpace(*resolveIP), family)
	var clockCal clockCalibrator

	log.Printf(
		"[qp-agent] started (ver=%s os=%q arch=%s cpu=%q cores=%d virt=%q interval=%s max_buffer=%d ip_family=%s cgroup_cpu=%t cgroup_scope=%s cf_access=%t stateless_short_conn=true zero_inbound=true)",
		agentVersion, meta.OSInfo, meta.Arch, meta.CPUModel, col.EffectiveCPUCores(meta.CPUCores), meta.VirtType, interval, maxBuf, family, *cgroupCPU, strings.TrimSpace(*cgroupScope), hasCFAccess,
	)

	var ring []collector.SamplePoint
	var ringCapture []time.Time
	var lastCollectTime time.Time

	collectSample := func() {
		pt := col.Collect()
		now := time.Now()
		pt.Ts = clockCal.NowUnix(now)
		if len(ring) > 0 && pt.Ts <= ring[len(ring)-1].Ts {
			elapsedSec := int64(now.Sub(lastCollectTime) / time.Second)
			if elapsedSec < 1 {
				elapsedSec = 1
			}
			pt.Ts = ring[len(ring)-1].Ts + elapsedSec
		}
		lastCollectTime = now
		ring = appendToRingBuffer(ring, pt, maxBuf)
		ringCapture = appendTimeToRing(ringCapture, now, maxBuf)
	}

	sendRing := func(ctx context.Context) bool {
		if len(ring) == 0 {
			return true
		}
		now := time.Now()
		reanchorRingTimestamps(ring, ringCapture, now, clockCal.Offset())
		payload := reportPayload{
			OSInfo:            meta.OSInfo,
			KernelInfo:        meta.KernelInfo,
			Arch:              meta.Arch,
			CPUCores:          col.EffectiveCPUCores(meta.CPUCores),
			CPUModel:          meta.CPUModel,
			VirtType:          meta.VirtType,
			AgentVersion:      agentVersion,
			ReportIntervalSec: int(interval / time.Second),
			RequestAck:        true,
			SentAt:            clockCal.NowUnix(now),
			Samples:           ring,
		}
		confirmed, err := drainReports(payload, func(bodyBytes []byte, sent int) (reportAck, error) {
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSpace(*endpoint), bytes.NewReader(bodyBytes))
			if err != nil {
				return reportAck{}, err
			}
			req.Close = true
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(*token))
			req.Header.Set("User-Agent", "QuietPulse-Agent/"+agentVersion)
			if hasCFAccess {
				req.Header.Set("CF-Access-Client-Id", accessID)
				req.Header.Set("CF-Access-Client-Secret", accessSecret)
			}

			t0 := time.Now()
			resp, err := client.Do(req)
			t1 := time.Now()
			if err != nil {
				return reportAck{}, err
			}
			defer resp.Body.Close()
			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				return reportAck{}, fmt.Errorf("server returned HTTP %d", resp.StatusCode)
			}
			if updated, delta := clockCal.ObserveResponse(resp.StatusCode, resp.Header.Get("Date"), t0, t1); updated && absDuration(delta) >= clockDeadband {
				log.Printf("[qp-agent] clock calibrated via HTTP Date header (offset=%s)", clockCal.Offset().Round(time.Second))
			}
			response, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
			if err != nil {
				return reportAck{}, err
			}
			if len(response) > 4096 {
				return reportAck{}, fmt.Errorf("report acknowledgement exceeds size limit")
			}
			ack, err := decodeReportAck(response, sent)
			if err != nil {
				return reportAck{}, fmt.Errorf("invalid report acknowledgement: %w", err)
			}
			return ack, nil
		})
		copy(ring, ring[confirmed:])
		clear(ring[len(ring)-confirmed:])
		ring = ring[:len(ring)-confirmed]
		copy(ringCapture, ringCapture[confirmed:])
		ringCapture = ringCapture[:len(ringCapture)-confirmed]
		if err != nil {
			log.Printf("[qp-agent] report deferred (%d samples retained): %v", len(ring), err)
			return false
		}
		return true
	}

	// Sample immediately on boot and anchor ticker BEFORE network I/O so slow initial dials never phase-shift sampling cadence
	collectSample()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	sendRing(context.Background())

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	for {
		select {
		case <-ticker.C:
			collectSample()
			sendRing(context.Background())
		case sig := <-sigCh:
			// Capture pre-shutdown / pre-reboot traffic delta and flush any buffered ring points within a bounded 4s window
			if shouldCollectShutdownSample(lastCollectTime, time.Now()) {
				collectSample()
			}
			if len(ring) > 0 {
				shutCtx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
				sendRing(shutCtx)
				cancel()
			}
			fmt.Fprintf(os.Stderr, "[qp-agent] received %s, exiting cleanly\n", sig)
			return
		}
	}
}

func shouldCollectShutdownSample(lastCollectAt, now time.Time) bool {
	if lastCollectAt.IsZero() {
		return false
	}
	return now.Sub(lastCollectAt) >= 2*time.Second
}
