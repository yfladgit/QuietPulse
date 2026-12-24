# Security Policy

## Architectural Security Guarantees

QuietPulse is intentionally engineered for private, sensitive Linux, OpenWrt, Alpine, and FreeBSD server fleets under strict defense-in-depth redlines:

1. **Zero Remote Control (Zero-RCE)**: The Go agent (`qp-agent`) is strictly read-only and push-only. It never opens WebSSH, never executes remote commands, never pulls remote configs, and never auto-updates.
2. **Zero Inbound Ports & Zero Active Probing**: The agent opens zero listening TCP/UDP sockets, sends zero ICMP/TCP latency pings, and performs zero third-party IP/GeoIP lookups.
3. **Stateless Short Connections**: Each report uses an ephemeral HTTPS POST (`DisableKeepAlives: true`, `KeepAlive: -1`, `req.Close = true`) with full TLS 1.2+ certificate and SNI verification; on `SIGTERM`/`SIGINT`, the agent captures a final delta and drains its in-memory ring buffer within a bounded `4s` shutdown window without holding persistent sockets.
4. **Least-Privilege Host Sandbox**: Runs under a dedicated unprivileged account (`qpagent`) inside a locked-down `systemd` sandbox (`ProtectSystem=strict`, `CapabilityBoundingSet=`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK AF_UNIX`, `MemoryMax=32M`, `CPUQuota=5%`), automatically adapting for unprivileged LXC/Podman containers lacking `CAP_SYS_ADMIN` (avoiding `226/NAMESPACE` failures while retaining `qpagent` user + `NoNewPrivileges=yes` + `MemoryMax=32M`), **OpenRC (Alpine Linux)** with injection-free `QP_*` environment parsing, **procd (OpenWrt / ImmortalWrt)**, and **FreeBSD `rc.d`**; `/etc/quietpulse/agent.env` is written atomically at `0640 root:qpagent`.
5. **Fail-Closed Binary Verification**: `install-agent.sh` (pure POSIX `/bin/sh` with `curl`/`wget`/`fetch` fallback) verifies the `\x7fELF` header, 64-bit class, target `e_machine` architecture (`x86_64`/`aarch64`), and full SHA-256 digest against `SHA256SUMS.txt` before replacing `/usr/local/bin/qp-agent` (including local `--binary` installs).
6. **Edge Auth, WebAuthn Passkey, Body Bounds & Quota Isolation**:
   - Production deployments fail closed (`HTTP 503`) if `ADMIN_PASSWORD` is unset.
   - Unauthenticated `/api/*` requests are rejected (`HTTP 401`) before touching Cloudflare D1.
   - Login brute-force protection, authenticated sensitive-action confirmation throttling (isolated bucket), and Passkey login-challenge issuance rate limiting run in Worker isolate memory (zero D1 write amplification) with IPv4:port, `[IPv6]:port`, and IPv6 `/64` normalization, backed by atomic D1 global active challenge caps (`100` login / `16` register).
   - Native zero-dependency **WebAuthn / Passkey** authentication verifies ES256 (P-256) and Ed25519 assertions via Cloudflare Workers Web Crypto API, consumes single-use challenges atomically via `DELETE ... RETURNING`, detects cloned authenticators via monotonic `signCount` verification, requires current admin password confirmation for binding and removing Passkeys (`POST /api/v1/auth/passkeys/:id/delete` + legacy `DELETE` alias), supports WebAuthn Signal API credential synchronization, and enforces strict same-origin `Origin` checks on both `login-options` and `login-verify`.
   - All JSON ingestion, enrollment, management, and backup import endpoints enforce streaming byte-bounded request-body limits (`16 KiB`–`256 KiB`, cancelling oversized/chunked streams immediately with `HTTP 413`).
   - Supports optional Cloudflare Access Service Token headers (`--cf-access-id` / `--cf-access-secret`) and separated custom report origins (`customReportOrigin`, strictly validated public HTTPS origin only).
   - Cookie-authenticated write endpoints enforce strict same-origin `Origin` and `Sec-Fetch-Site` checks, plus `Cache-Control: no-store`.
   - Per-node Bearer tokens and single-use enrollment keys are stored only as SHA-256 hashes; enrollment keys are atomically burned via `DELETE ... RETURNING`.
   - Config backup export (`/api/v1/backup/export`) strictly strips all node token hashes, all panel AES-GCM ciphertexts (including SMTP password, Custom Webhook URL/header secrets, and extra IM/Webhook vault channels), read-only API tokens, Cloudflare Analytics tokens, and panel custom Telegram proxy bases; import (`/api/v1/backup/import`) preserves existing tokens, telemetry, and vault secrets untouched and refuses to redirect saved SMTP passwords to a different host/port.
   - Panel-configured Email / IM / Webhook alert credentials (Direct SMTP password, WeCom, Telegram, Bark, Feishu with optional HMAC-SHA256 secret, DingTalk with optional HMAC-SHA256 secret, Discord, Ntfy, and Custom Template Webhook URL + optional Header secret) and optional Cloudflare Analytics API tokens are encrypted at rest with **AES-256-GCM** (key derived from `SESSION_SECRET` / `ADMIN_PASSWORD`, random 96-bit IV), write-only in the API (never echoed back in plaintext or ciphertext), and strictly validated server-side against official/public HTTPS endpoints, private/loopback SSRF hosts, redirect-following (`redirect: "manual"`), port-25 plaintext SMTP, CRLF command injection, JSON/form template injection (context-aware escaping), and credential redirection (changing `tgApiBase`, `smtpHost`/`smtpPort`, or `customWebhookUrl` while a paired panel secret exists requires supplying a fresh secret; Worker Secrets are strictly isolated from panel host overrides).
   - **Revocable Read-Only API Tokens (`qpro_`)**: Stored exclusively as SHA-256 hashes (max 8), issued/revoked only with current admin password confirmation and logged to `events`. Requests failing the strict `^qpro_[a-f0-9]{48}$` pre-check return `HTTP 401` with **0 D1 reads**, valid tokens incur **0 D1 writes** (no `last_used_at` updates), an isolated IP rate limiter locks after 20 invalid guesses in 10 minutes, and access is locked strictly to `GET /api/v1/overview` (redacting `email_to`, `custom_report_origin`, `default_dev_password`, `token_hint`, and by default `notes`), `GET /api/v1/servers/:id/history`, and `GET /api/v1/events` (returning `HTTP 403` on all other routes).
   - **Privacy-First Upstream Update Checks**: Optional release checks (`GET /api/v1/system/update-check`) are strictly read-only, admin-authenticated, and proxied anonymously from the Cloudflare Worker edge via `github.com/<validated owner/repo>/releases/latest` (302 `Location` allowlist, never following external redirects) and best-effort `releases.atom` metadata (zero `api.github.com` shared-IP rate limits, zero browser external requests preserving `connect-src 'self'` CSP, zero instance identifiers/telemetry sent, 10-minute Isolate memory cache with zero D1 consumption, and never auto-executing upgrades). Weekly digest update reminders are opt-in (default `false`), and all upstream checks can be completely disabled via `UPDATE_CHECK_ENABLED=false`.

## Supported Versions

Security fixes are applied to the latest release on the `main` branch.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories (**Security -> Advisories -> Report a vulnerability**) on this repository. Include:

- Affected component (`worker/`, `agent/`, or `install-agent.sh`)
- Reproduction steps or proof of concept
- Potential security impact and any suggested remediation

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
