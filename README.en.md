# QuietPulse

**[简体中文](README.md)** ｜ **English**

[![CI](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml/badge.svg)](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/yfladgit/QuietPulse?display_name=tag&color=10b981)](https://github.com/yfladgit/QuietPulse/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-06b6d4.svg)](LICENSE)
[![Cloudflare Free Tier](https://img.shields.io/badge/Cloudflare_Free_Tier-Workers_%2B_D1-6366f1.svg)](https://yfladgit.github.io/QuietPulse/guide/billing-and-alerts)

A **read-only, zero-inbound-port** private server monitor running on **Cloudflare Workers + D1** — no central monitoring server to maintain, built for mixed Linux, Alpine, OpenWrt, and FreeBSD fleets.

> **Docs**: [yfladgit.github.io/QuietPulse](https://yfladgit.github.io/QuietPulse/) ｜ **Interactive Demo (No Login)**: [Launch Live Demo](https://yfladgit.github.io/QuietPulse/demo/index.html?lang=en) ｜ **1-Prompt AI Deploy**: [DEPLOY_WITH_AI.md](DEPLOY_WITH_AI.md)

![QuietPulse Preview](docs/assets/social-preview.png)

---

## Highlights

- **Read-only & zero inbound ports**: Static Go agent pushes metrics one-way only — no WebSSH, no remote command execution, no auto-updater, no listening ports, and no ICMP/TCP probes.
- **No central server, free-tier friendly**: Sends one short-lived HTTPS POST every 60s (no WebSockets or Durable Objects) with a 2–3h in-memory ring buffer for outage backfill. At 60s interval, 6–10 nodes use ~27%–44% of D1's free daily write quota, ~88% at 20 nodes (switch to 120s to double capacity).
- **Accurate traffic & FinOps tracking**: Per-node TX-only / bidirectional / max-dir modes, calendar-month or rolling N-day cycles (e.g. 30d), 1000 (GB) vs 1024 (GiB) base, custom billing timezones, reboot continuity, automatic filtering of Docker/WAF/WireGuard virtual bridges + ZFS same-pool deduplication, offline multi-currency cost, amortized remaining value, and optional auto-renew expiry extension.
- **Flexible alert channels with low noise**: Parallel delivery via Cloudflare Email, **Direct SMTP** (`cloudflare:sockets` on 465/587/2525 with presets for Gmail/Outlook/Fastmail/QQ/163 & 3 email templates including Card HTML), Resend, Brevo, Telegram, Discord, Ntfy, Bark, Feishu/Lark, DingTalk, WeCom, and **Custom Template Webhooks** (context-aware JSON/form escaping, presets for Slack/Gotify/ServerChan/PushPlus, AES-256-GCM encrypted at rest). Covers offline tolerance, kernel OOM kills, sustained CPU/disk/Swap/TCP connection alerts, per-node mute windows, and weekly digests.
- **Broad host support, Passkey & widgets**: Single POSIX `/bin/sh` installer supports systemd (including unprivileged LXC), Alpine OpenRC, OpenWrt procd, and FreeBSD `rc.d`, with zero-outbound HTTP `Date` clock-skew calibration and nested cgroup core detection. Bilingual (`zh / en`) PWA dashboard with native WebAuthn / Passkey unlock, sanitized JSON backup, revocable `qpro_` read-only API tokens (with official [iOS Scriptable widget](docs/widgets/quietpulse-scriptable.js)), and optional Cloudflare GraphQL real D1/Workers usage monitoring.

---

## Good Fit vs. Non-Goals

| Great fit for QuietPulse | Better served by Nezha / Komari / Beszel |
| :--- | :--- |
| Personal fleets (5–20 hosts) without maintaining a central monitor box | Public unauthenticated status pages |
| Hosts where WebSSH, remote exec, or open ports are unacceptable | Built-in WebSSH or remote batch commands |
| Mixed VPS billing rules, multi-mount disks, and renewal reminders | Multi-region ICMP/TCP latency & packet-loss probing |

---

## Quick Start (Cloudflare Free Tier)

Prerequisites (used only briefly during build & deploy; no Go toolchain needed): Node.js `>= 22.13` and `pnpm >= 9`.

```bash
cd worker
cp wrangler.example.jsonc wrangler.jsonc

# 1. Authenticate Wrangler & create your free D1 database
npx wrangler login
npx wrangler d1 create quietpulse-db --location apac
# Paste the returned database_id and your custom domain into worker/wrangler.jsonc

# 2. Install tools, apply remote D1 migrations, and set secrets
pnpm install
pnpm run db:migrate:remote
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET

# 3. Fetch & SHA-256 verify prebuilt static agent binaries, run tests, and deploy
pnpm run upgrade -- --skip-git
```

### Enroll Any Linux / Alpine / OpenWrt / FreeBSD Host

In your dashboard, click **+ Add Node → Quick enroll command** (or **Settings → Nodes**) to generate a single-use key, then run on the host:

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- \
  --enroll-key "qpe_<single_use_key>"
```

*(On minimal OpenWrt routers without `curl` or `sudo`, run as `root` with `wget -qO-` instead of `curl -fsSL`.)*

### In-Place Agent Upgrade (Preserves Token & Config)

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- --upgrade-only
```

---

## Docs & License

- Security architecture & vulnerability disclosure: [SECURITY.md](SECURITY.md)
- Full operations & D1 diagnostics manual: [OPS_MANUAL.md](OPS_MANUAL.md)
- Contributing guide: [CONTRIBUTING.md](CONTRIBUTING.md)
- Released under the [MIT License](LICENSE).

---

## Community & Friends

- **[LINUX DO](https://linux.do/)** — Where possible begins.
