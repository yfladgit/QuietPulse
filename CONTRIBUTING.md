# Contributing to QuietPulse

Thank you for your interest in contributing to QuietPulse!

## Architectural Non-Goals (Redlines)

Before opening a PR, please ensure your change respects QuietPulse's core architectural boundaries:

- **No remote control / RCE / WebSSH / auto-update / remote config pull** on the Linux agent.
- **No inbound listening sockets** or persistent WebSocket / Durable Objects connections.
- **No active ICMP/TCP ping probing** or third-party IP/GeoIP API calls from the agent.
- **Zero third-party runtime dependencies** for both the Go agent (`CGO_ENABLED=0`, stdlib only) and the Web frontend (vanilla TypeScript + native HTML/CSS/SVG, no heavy UI frameworks).
- **Zero D1 writes on unauthenticated requests** to protect Cloudflare D1 Free-tier quotas.

## Local Development Setup

### Prerequisites
- Node.js `>= 22.13` (recommended `24.x` with native `node:sqlite`)
- `pnpm >= 9.x`
- Go `>= 1.23` (optional, for agent development)

### Worker & Web UI
```bash
cd worker
cp wrangler.example.jsonc wrangler.jsonc
pnpm install
pnpm run typecheck
pnpm run build:web
pnpm test
pnpm run db:migrate:local
pnpm run dev
```

In a second terminal, you can seed 6 demo nodes with 90 days of synthetic telemetry:
```bash
cd worker
pnpm run seed:local
```

### Go Agent
```bash
cd agent
go vet ./...
go test -v ./...
```

## Pull Request Checklist

- [ ] Worker and Web UI pass `pnpm run check:version`, `pnpm run typecheck`, `pnpm run build:web`, and `pnpm test`.
- [ ] Any Go agent changes pass `go vet ./...` (including `GOOS=linux` and `GOOS=freebsd`) and `go test -race -v ./...`.
- [ ] Any D1 schema change includes an additive migration under `worker/migrations/` and matching coverage under `worker/test/*.test.mjs`.
- [ ] No personal domains, emails, D1 `database_id`, tokens, or secrets are committed (`worker/wrangler.jsonc` is gitignored).
- [ ] Web UI preserves strict `script-src 'self'` CSP (no inline `<script>` tags) and uses `esc()` for dynamic HTML interpolation.
