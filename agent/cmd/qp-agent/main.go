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
	"syscall"
	"time"

	"quietpulse/agent/internal/collector"
)

var agentVersion = "1.2.1"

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

func buildShortConnClient(resolveIPRaw string) *http.Client {
	candidates := parseResolveIPs(resolveIPRaw)
	perDialTimeout := 6 * time.Second
	clientTimeout := 14 * time.Second
	if len(candidates) > 1 {
		perDialTimeout = 4 * time.Second
		clientTimeout = 18 * time.Second
	}

	dialer := &net.Dialer{
		Timeout:   perDialTimeout,
		KeepAlive: -1, // Disable TCP keep-alive probes
	}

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
			if len(candidates) == 0 {
				return dialer.DialContext(ctx, network, addr)
			}
			_, port, err := net.SplitHostPort(addr)
			if err != nil {
				return dialer.DialContext(ctx, network, addr)
			}
			for _, ip := range candidates {
				target := net.JoinHostPort(ip, port)
				attemptCtx, cancel := context.WithTimeout(ctx, perDialTimeout)
				conn, dialErr := dialer.DialContext(attemptCtx, network, target)
				cancel()
				if dialErr == nil {
					return conn, nil
				}
			}
			// All preferred edge IPs failed -> fall back gracefully to default DNS resolution
			return dialer.DialContext(ctx, network, addr)
		},
	}

	return &http.Client{
		Transport: transport,
		Timeout:   clientTimeout,
	}
}

func main() {
	var (
		endpoint     = flag.String("endpoint", envOrDefault("QP_ENDPOINT", ""), "QuietPulse Worker report URL (e.g. https://pulse.example.com/api/v1/report)")
		token        = flag.String("token", envOrDefault("QP_TOKEN", ""), "Per-server isolated Bearer token")
		intervalStr  = flag.String("interval", envOrDefault("QP_INTERVAL", "60s"), "Sampling & reporting interval (min 30s)")
		bufferPoints = flag.Int("buffer-points", envIntOrDefault("QP_BUFFER_POINTS", 120), "Max in-memory buffered samples during network outage (default 120 = 2h at 60s)")
		iface        = flag.String("iface", envOrDefault("QP_IFACE", ""), "Optional comma-separated NIC names (empty = auto-exclude virtual NICs)")
		diskPath     = flag.String("disk-path", envOrDefault("QP_DISK_PATH", "/"), "Filesystem mount path to monitor")
		resolveIP    = flag.String("resolve-ip", envOrDefault("QP_RESOLVE_IP", ""), "Optional comma-separated Cloudflare edge IP overrides (IPv4/IPv6) with automatic DNS fallback")
		noPing       = flag.Bool("no-ping", true, "Strictly disable active ICMP/TCP latency probing (always enforced)")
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

	meta := collector.ReadHostMeta()
	col := collector.New(*diskPath, *iface)
	client := buildShortConnClient(strings.TrimSpace(*resolveIP))

	log.Printf(
		"[qp-agent] started (ver=%s os=%q arch=%s cpu=%q virt=%q interval=%s max_buffer=%d stateless_short_conn=true zero_inbound=true)",
		agentVersion, meta.OSInfo, meta.Arch, meta.CPUModel, meta.VirtType, interval, maxBuf,
	)

	var ring []collector.SamplePoint

	flushOnce := func() {
		pt := col.Collect()
		ring = appendToRingBuffer(ring, pt, maxBuf)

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
			return
		}

		req, err := http.NewRequest(http.MethodPost, strings.TrimSpace(*endpoint), bytes.NewReader(bodyBytes))
		if err != nil {
			log.Printf("[qp-agent] invalid endpoint: %v", err)
			return
		}
		req.Close = true
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(*token))
		req.Header.Set("User-Agent", "QuietPulse-Agent/"+agentVersion)

		resp, err := client.Do(req)
		if err != nil {
			log.Printf("[qp-agent] report deferred (%d buffered): %v", len(ring), err)
			return
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()

		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			ring = ring[:0]
			return
		}
		log.Printf("[qp-agent] server returned HTTP %d (%d samples retained in ring buffer)", resp.StatusCode, len(ring))
	}

	// Initial heartbeat immediately on boot
	flushOnce()

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	for {
		select {
		case <-ticker.C:
			flushOnce()
		case sig := <-sigCh:
			fmt.Fprintf(os.Stderr, "[qp-agent] received %s, exiting cleanly\n", sig)
			return
		}
	}
}
