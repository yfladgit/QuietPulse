# Security Policy

## Architectural Security Guarantees

QuietPulse is intentionally engineered for private, sensitive Linux VPS fleets under strict defense-in-depth redlines:

1. **Zero Remote Control (Zero-RCE)**: The Go agent (`qp-agent`) is strictly read-only and push-only. It never opens WebSSH, never executes remote commands, never pulls remote configs, and never auto-updates.
2. **Zero Inbound Ports & Zero Active Probing**: The agent opens zero listening TCP/UDP sockets, sends zero ICMP/TCP latency pings, and performs zero third-party IP/GeoIP lookups.
3. **Stateless Short Connections**: Each report uses an ephemeral HTTPS POST (`DisableKeepAlives: true`, `KeepAlive: -1`, `req.Close = true`) with full TLS 1.2+ certificate and SNI verification.
4. **Least-Privilege Host Sandbox**: Runs under a dedicated unprivileged account (`qpagent`) inside a locked-down `systemd` sandbox (`ProtectSystem=strict`, `CapabilityBoundingSet=`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK AF_UNIX`, `MemoryMax=32M`, `CPUQuota=5%`), with `/etc/quietpulse/agent.env` written atomically at `0640 root:qpagent`.
5. **Fail-Closed Binary Verification**: `install-agent.sh` verifies both the `\x7fELF` header and full SHA-256 digest against `SHA256SUMS.txt` before replacing `/usr/local/bin/qp-agent`.
6. **Edge Auth & Quota Isolation**:
   - Production deployments fail closed (`HTTP 503`) if `ADMIN_PASSWORD` is unset.
   - Unauthenticated `/api/*` requests are rejected (`HTTP 401`) before touching Cloudflare D1.
   - Login brute-force protection runs in Worker isolate memory (zero D1 write amplification).
   - Cookie-authenticated write endpoints enforce strict same-origin `Origin` and `Sec-Fetch-Site` checks, plus `Cache-Control: no-store`.
   - Per-node Bearer tokens and single-use enrollment keys are stored only as SHA-256 hashes; enrollment keys are atomically burned via `DELETE ... RETURNING`.
   - Panel-configured IM alert credentials (`WECOM_WEBHOOK_URL`, `TG_BOT_TOKEN`) are encrypted at rest with **AES-256-GCM** (key derived from `SESSION_SECRET` / `ADMIN_PASSWORD`, random 96-bit IV), write-only in the API (never echoed back in plaintext or ciphertext), and strictly validated server-side against official endpoints, private/loopback SSRF hosts, redirect-following, and custom-proxy token redirection (Worker Secret `TG_BOT_TOKEN` is isolated from panel proxy overrides, and changing a custom `tgApiBase` requires supplying a fresh `tgBotToken`).

## Supported Versions

Security fixes are applied to the latest release on the `main` branch.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories (**Security -> Advisories -> Report a vulnerability**) on this repository. Include:

- Affected component (`worker/`, `agent/`, or `install-agent.sh`)
- Reproduction steps or proof of concept
- Potential security impact and any suggested remediation

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
