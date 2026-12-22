# QuietPulse

**简体中文**：[README.md](README.md) ｜ **English**: `README.en.md`

[![CI](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml/badge.svg)](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/yfladgit/QuietPulse?display_name=tag&color=10b981)](https://github.com/yfladgit/QuietPulse/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-06b6d4.svg)](LICENSE)
[![Cloudflare Free Tier](https://img.shields.io/badge/Cloudflare_Free_Tier-20%2B_Nodes-6366f1.svg)](OPS_MANUAL.md)

A **Zero-RCE, Zero-Inbound-Port** private server telemetry & billing monitor built natively on **Cloudflare Workers + D1 + Cron Triggers**, designed for mixed Linux, OpenWrt, Alpine, and FreeBSD fleets — running comfortably inside the Cloudflare Free Tier with **zero third-party runtime dependencies**.

> 🌐 **Documentation Site**: [https://yfladgit.github.io/QuietPulse/](https://yfladgit.github.io/QuietPulse/) ｜ ⚡ **Zero-Backend Interactive Demo (English)**: [Launch Live Demo](https://yfladgit.github.io/QuietPulse/demo/index.html?lang=en) ｜ 🤖 **1-Prompt AI Deployment**: [DEPLOY_WITH_AI.md](DEPLOY_WITH_AI.md)

![QuietPulse Social Preview](docs/assets/social-preview.png)

---

## Why QuietPulse? (Core Architecture & Security Redlines)

1. **Truly Silent 60s Stateless Short-Connections (Zero Long-Lived Sockets)**
   - No Durable Objects, no WebSockets, no persistent TCP connections.
   - Static Go agent (`CGO_ENABLED=0`) sends one stateless `HTTPS POST` every `60s` with HTTP/TCP Keep-Alive explicitly disabled, closing immediately after delivery.
   - Pre-shutdown / pre-reboot `SIGTERM/SIGINT` signal trap captures final byte deltas and drains the in-memory ring buffer (120–180 samples = 2–3h outage resilience) within a bounded `4s` window — zero lost traffic across reboots or network jitter.
2. **Zero-RCE, Zero Inbound Ports, Zero Active Probing**
   - No WebSSH, no remote command execution, no auto-updater, no ICMP/TCP ping sweeps, and zero third-party GeoIP lookups (Cloudflare `request.cf` classifies regions natively at the edge).
   - Isolated per-server Bearer tokens (stored only as SHA-256 hashes in D1) + burn-after-use single-command enrollment (`--enroll-key qpe_...`).
   - Universal POSIX `/bin/sh` installer with fail-closed ELF `e_machine` + SHA-256 verification across **systemd** (auto-detecting unprivileged LXC/Podman without `CAP_SYS_ADMIN`), **OpenRC** (Alpine), **procd** (OpenWrt / ImmortalWrt routers), and **FreeBSD `rc.d`**.
3. **Precision Billing, Deep Read-Only `/proc` & `sysctl` Telemetry, and FinOps**
   - Excludes virtual/overlay NICs (`docker*`, `veth*`, `tun*`, `wg*`, custom Linux bridges, WireGuard, VXLAN, MACVLAN, VLAN).
   - Per-node **1000-base (GB) vs. 1024-base (GiB)**, custom billing timezones, automatic historical byte reconstruction when adjusting reset days mid-cycle, and 30d/90d sample-weighted live charts with zero 59-minute blind spot.
   - Read-only `CPU Steal %`, container cgroup v2/v1 CPU & working-set RAM quota (`--cgroup-cpu`), **kernel/cgroup `oom_kill` edge alerts**, **dual-stack IPv4+IPv6 TCP `inuse / TIME_WAIT` socket counts**, **multi-mount disk deduplication** (`QP_DISK_PATH=/,/data`), and offline multi-currency **FinOps** holding cost summary.
4. **8 Zero-Dependency Encrypted Alert Channels + Maintenance Mute + Weekly Digest**
   - Parallel delivery via **Cloudflare Email (`send_email`) / Resend / Brevo**, **Telegram**, **Discord**, **Ntfy** (UTF-8 JSON + Bearer token), **Bark (iOS `timeSensitive`)**, **Feishu / Lark** (HMAC-SHA256), **DingTalk** (HMAC-SHA256), and **WeCom**.
   - Panel **AES-256-GCM** write-only encrypted vault + strict anti-SSRF validation, **Maintenance Mute Windows** (`1h / 6h / 24h` — mutes external pushes while keeping telemetry & billing 100% active), **Weekly Health & Renewal Digest**, and bilingual (`zh / en`) push templates.
5. **Passwordless WebAuthn / Passkey + Bilingual Native Web / PWA + 1-Command Upgrade**
   - Native edge **WebAuthn / Passkey** verification (Touch ID, Face ID, Windows Hello, YubiKey via Web Crypto ES256 P-256 & Ed25519 — zero npm runtime packages).
   - Instant `zh / en` UI toggle, `light-dark()` theme engine, installable **PWA** (without caching Service Workers so telemetry is always live), `pnpm run upgrade` helper, **privacy-first edge release check** (on-demand or opt-in weekly digest check via Cloudflare edge only — zero browser external fetch, zero GitHub API rate-limit issues, disable anytime via `UPDATE_CHECK_ENABLED=false`), and sanitized JSON config backup/restore.

---

## Quick Start (Cloudflare Free Tier)

Prerequisites (used only for ~1 minute during build & deploy): Node.js `>= 22.13` (`24.x` recommended) and `pnpm >= 9`.

```bash
cd worker
cp wrangler.example.jsonc wrangler.jsonc

# 1. Authenticate Wrangler & create your free D1 database
npx wrangler login
npx wrangler d1 create quietpulse-db --location apac
# Paste the returned database_id and your custom domain into worker/wrangler.jsonc

# 2. Install dev tools, apply remote D1 migrations, and set secrets
pnpm install
pnpm run db:migrate:remote
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET

# 3. Fetch & verify prebuilt static agent binaries (no Go toolchain required) and deploy!
pnpm run upgrade -- --skip-git
```

### Enroll Any Linux / OpenWrt / Alpine / FreeBSD Host

Generate a single-use enrollment key in your QuietPulse dashboard (**+ Add Node → Quick enroll command**, or **Settings → Nodes**) and run on the target host:

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- \
  --enroll-key "qpe_<your_single_use_key>"
```

*(On minimal OpenWrt routers without `curl` or `sudo`, run as `root`: `wget -qO- https://pulse.example.com/install-agent.sh | sh -s -- --enroll-key "qpe_..."`)*

### In-Place Fleet Binary Upgrade (Preserves Token & Custom Edge IPs)

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- --upgrade-only
```

---

## Security & License

- Security architecture & vulnerability disclosure: [SECURITY.md](SECURITY.md)
- Operations & D1 budget manual: [OPS_MANUAL.md](OPS_MANUAL.md)
- Released under the [MIT License](LICENSE).

---

## Community & Friends

- **[LINUX DO](https://linux.do/)** — Where possible begins.
