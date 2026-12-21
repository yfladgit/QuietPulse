package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"quietpulse/agent/internal/collector"
)

var agentVersion = "1.4.2"

type reportPayload struct {
	OSInfo       string                  `json:"os_info,omitempty"`
	KernelInfo   string                  `json:"kernel_info,omitempty"`
	Arch         string                  `json:"arch,omitempty"`
	CPUCores     int                     `json:"cpu_cores,omitempty"`
	CPUModel     string                  `json:"cpu_model,omitempty"`
	VirtType     string                  `json:"virt_type,omitempty"`
	AgentVersion string                  `json:"agent_version,omitempty"`
	Samples      []collector.SamplePoint `json:"samples"`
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

func appendToRingBuffer(ring []collector.SamplePoint, pt collector.SamplePoint, maxBuf int) []collector.SamplePoint {
	ring = append(ring, pt)
	if maxBuf > 0 && len(ring) > maxBuf {
		ring = ring[len(ring)-maxBuf:]
	}
	return ring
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
		cgroupCPU      = flag.Bool("cgroup-cpu", envBoolOrDefault("QP_CGROUP_CPU", false), "Account CPU usage from container cgroup v2/v1 instead of host /proc/stat")
		noPing         = flag.Bool("no-ping", true, "Strictly disable active ICMP/TCP latency probing (always enforced)")
	)
	flag.Parse()
	_ = noPing // QuietPulse never includes active ping probing by architectural redline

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
	} else if maxBuf > 180 {
		maxBuf = 180
	}

	family := normalizeIPFamily(*ipFamily)
	accessID := strings.TrimSpace(*cfAccessID)
	accessSecret := strings.TrimSpace(*cfAccessSecret)
	hasCFAccess := accessID != "" && accessSecret != ""

	meta := collector.ReadHostMeta()
	col := collector.NewWithOptions(*diskPath, *iface, *cgroupCPU)
	client := buildShortConnClient(strings.TrimSpace(*resolveIP), family)

	log.Printf(
		"[qp-agent] started (ver=%s os=%q arch=%s cpu=%q virt=%q interval=%s max_buffer=%d ip_family=%s cgroup_cpu=%t cf_access=%t stateless_short_conn=true zero_inbound=true)",
		agentVersion, meta.OSInfo, meta.Arch, meta.CPUModel, meta.VirtType, interval, maxBuf, family, *cgroupCPU, hasCFAccess,
	)

	var ring []collector.SamplePoint
	var lastCollectTime time.Time

	collectSample := func() {
		pt := col.Collect()
		lastCollectTime = time.Now()
		ring = appendToRingBuffer(ring, pt, maxBuf)
	}

	sendRing := func(ctx context.Context) bool {
		if len(ring) == 0 {
			return true
		}
		payload := reportPayload{
			OSInfo:       meta.OSInfo,
			KernelInfo:   meta.KernelInfo,
			Arch:         meta.Arch,
			CPUCores:     meta.CPUCores,
			CPUModel:     meta.CPUModel,
			VirtType:     meta.VirtType,
			AgentVersion: agentVersion,
			Samples:      ring,
		}
		bodyBytes, err := json.Marshal(payload)
		if err != nil {
			return false
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSpace(*endpoint), bytes.NewReader(bodyBytes))
		if err != nil {
			log.Printf("[qp-agent] invalid endpoint: %v", err)
			return false
		}
		req.Close = true
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(*token))
		req.Header.Set("User-Agent", "QuietPulse-Agent/"+agentVersion)
		if hasCFAccess {
			req.Header.Set("CF-Access-Client-Id", accessID)
			req.Header.Set("CF-Access-Client-Secret", accessSecret)
		}

		resp, err := client.Do(req)
		if err != nil {
			log.Printf("[qp-agent] report deferred (%d buffered): %v", len(ring), err)
			return false
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()

		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			ring = ring[:0]
			return true
		}
		log.Printf("[qp-agent] server returned HTTP %d (%d samples retained in ring buffer)", resp.StatusCode, len(ring))
		return false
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
