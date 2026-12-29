# QuietPulse

**[简体中文](README.md)** ｜ **English**

[![CI](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml/badge.svg)](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/yfladgit/QuietPulse?display_name=tag&color=10b981)](https://github.com/yfladgit/QuietPulse/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-06b6d4.svg)](LICENSE)
[![Cloudflare Free Tier](https://img.shields.io/badge/Cloudflare_Free_Tier-Workers_%2B_D1-0e7490.svg)](https://yfladgit.github.io/QuietPulse/guide/billing-and-alerts)

A **read-only, zero-inbound-port** private server monitor running on **Cloudflare Workers + D1** — no central monitoring server to maintain, built for mixed Linux, Alpine, OpenWrt, and FreeBSD fleets.

> **Docs**: [yfladgit.github.io/QuietPulse](https://yfladgit.github.io/QuietPulse/) ｜ **Interactive Demo (No Login)**: [Launch Live Demo](https://yfladgit.github.io/QuietPulse/demo/index.html?lang=en) ｜ **1-Prompt AI Deploy**: [DEPLOY_WITH_AI.md](DEPLOY_WITH_AI.md)

![QuietPulse Preview](docs/assets/social-preview.png)

---

## Highlights

- **Read-only & zero inbound ports**: Static Go agent pushes metrics one-way only — no WebSSH, no remote command execution, no auto-updater, no listening ports, and no ICMP/TCP probes.
- **No central server, free-tier friendly**: Sends one short-lived HTTPS POST every 60s (no WebSockets or Durable Objects) with a 2–3h in-memory ring buffer for outage backfill. At 60s interval, 6–10 nodes use ~27%–44% of D1's free daily write quota, ~88% at 20 nodes (switch to 120s to double capacity).
- **Accurate traffic, burn-rate forecast & fleet governance**: Per-node TX-only / bidirectional / max-dir modes, calendar-month or rolling N-day cycles (e.g. 30d), 1000 (GB) vs 1024 (GiB) base, custom billing timezones, reboot continuity, and **pure-frontend cycle traffic burn-rate projection**; 8-way overview sorting & **atomic batch node governance** (mute / tags / timing); automatic filtering of Docker/WAF/WireGuard virtual bridges + ZFS same-pool deduplication; **24-cycle billing archive with CSV export**, offline multi-currency cost, amortized remaining value, optional auto-renew expiry extension, and **RFC 5545 `.ics` renewal calendar export**.
- **Flexible alert channels with recovery context & audit CSV**: Parallel delivery via Cloudflare Email, **Direct SMTP** (`cloudflare:sockets` on 465/587/2525 with presets for Gmail/Outlook/Fastmail/QQ/163 & 3 email templates including Card HTML), Resend, Brevo, Telegram, Discord, Ntfy, Bark, Feishu/Lark, DingTalk, WeCom, and **Custom Template Webhooks** (context-aware JSON/form escaping, presets for Slack/Gotify/ServerChan/PushPlus, AES-256-GCM encrypted at rest). Covers node tags & filtered views, **per-node alert threshold overrides**, **Quiet Hours** (with critical breakthrough), offline tolerance, kernel OOM kills, 7 sustained resource alerts with **duration & peak values on recovery**, server-side multi-dimensional event search (including failed deliveries & system audits) + formula-safe CSV export, optional hardware temperature, per-node mute windows, and weekly digests.
- **Broad host support, Passkey & expiring scoped tokens**: Single POSIX `/bin/sh` installer supports systemd (including unprivileged LXC), Alpine OpenRC, OpenWrt procd, and FreeBSD `rc.d` (`amd64`/`arm64` + optional 32-bit `linux/armv7`), supports lossless `--upgrade-only --interval 120s` tuning with automatic Agent interval sync & `3×` offline floor protection, zero-outbound HTTP `Date` clock-skew calibration, and nested cgroup core detection. Bilingual (`zh / en`) PWA dashboard with native WebAuthn / Passkey unlock, sanitized JSON backup, revocable **node-scoped & optional-TTL `qpro_` read-only API tokens** (with official [iOS Scriptable](docs/widgets/quietpulse-scriptable.js), [macOS SwiftBar](docs/widgets/quietpulse-swiftbar.1m.sh), and [Homepage](docs/widgets/homepage-customapi.yaml) templates), and exact D1 free-tier budget guard / optional Cloudflare GraphQL live usage panel.

---

## Good Fit vs. Non-Goals

| Great fit for QuietPulse | Better served by Nezha / Komari / Beszel |
| :--- | :--- |
| Personal fleets (5–20 hosts) without maintaining a central monitor box | Public unauthenticated status pages |
| Hosts where WebSSH, remote exec, or open ports are unacceptable | Built-in WebSSH or remote batch commands |
| Mixed VPS billing rules, multi-mount disks, and renewal reminders | Multi-region ICMP/TCP latency & packet-loss probing |

---

## Quick Start (Cloudflare Free Tier)

### Option 1: Interactive 1-Command Setup Wizard (~2 min)

Prerequisites (used only briefly during build & deploy; no Go toolchain needed): Node.js `>= 22.13` and `pnpm >= 9`.

```bash
cd worker
pnpm install
pnpm run setup
```

`pnpm run setup` guides you through Cloudflare login, D1 creation, generating `wrangler.jsonc` (without requiring Email Routing), setting `SESSION_SECRET` / `ADMIN_PASSWORD`, applying remote migrations, preparing Agent binaries (`static`, `edge_proxy`, or `github`), running tests, deploying, and running 6-point production smoke checks. To upgrade later, run `pnpm run upgrade`.

### Option 2: Zero-Local-Environment Cloud Deploy (GitHub Actions)

Fork this repository, add `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `QP_DOMAIN` to your repository Actions Secrets/Variables, then click **Actions → Deploy QuietPulse to Cloudflare (Manual) → Run workflow** (supports zero-upload `edge_proxy` mode or bundled `static` mode with automatic D1 migrations and post-deploy smoke verification).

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
