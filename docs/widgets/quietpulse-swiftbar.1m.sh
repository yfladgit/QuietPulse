#!/usr/bin/env bash
# <xbar.title>QuietPulse Fleet Status</xbar.title>
# <xbar.version>v1.6.0</xbar.version>
# <xbar.author>QuietPulse</xbar.author>
# <xbar.desc>Display QuietPulse read-only fleet status, CPU/RAM/Traffic usage, and upcoming renewals in the macOS menu bar (SwiftBar / xbar).</xbar.desc>
# <xbar.dependencies>curl,python3</xbar.dependencies>
# <swiftbar.hideAbout>true</swiftbar.hideAbout>
# <swiftbar.hideRunInTerminal>true</swiftbar.hideRunInTerminal>
# <swiftbar.hideLastUpdated>false</swiftbar.hideLastUpdated>
# <swiftbar.hideDisablePlugin>true</swiftbar.hideDisablePlugin>
# <swiftbar.hideSwiftBar>true</swiftbar.hideSwiftBar>
#
# Installation:
#   1. Issue a revocable `qpro_` Read-Only API Token in QuietPulse -> Settings -> System.
#   2. Copy this script to your SwiftBar / xbar plugins folder and `chmod +x quietpulse-swiftbar.1m.sh`.
#   3. Fill in QP_BASE_URL and QP_RO_TOKEN below (or set them in your environment / SwiftBar vars).

set -euo pipefail

QP_BASE_URL="${QP_BASE_URL:-https://pulse.example.com}"
QP_RO_TOKEN="${QP_RO_TOKEN:-qpro_replace_with_your_readonly_token}"
# Optional Cloudflare Access Service Token (only needed if /api/v1/overview is behind CF Access)
QP_CF_ACCESS_ID="${QP_CF_ACCESS_ID:-}"
QP_CF_ACCESS_SECRET="${QP_CF_ACCESS_SECRET:-}"

BASE_CLEAN="${QP_BASE_URL%/}"
if [ -z "$QP_RO_TOKEN" ] || [ "$QP_RO_TOKEN" = "qpro_replace_with_your_readonly_token" ]; then
  echo "QP: setup | color=orange"
  echo "---"
  echo "Set QP_BASE_URL and QP_RO_TOKEN in this script"
  exit 0
fi

CURL_ARGS=(
  -fsSL
  --connect-timeout 6
  --max-time 12
  -H "Authorization: Bearer ${QP_RO_TOKEN}"
  -H "Accept: application/json"
)
if [ -n "$QP_CF_ACCESS_ID" ] && [ -n "$QP_CF_ACCESS_SECRET" ]; then
  CURL_ARGS+=(
    -H "CF-Access-Client-Id: ${QP_CF_ACCESS_ID}"
    -H "CF-Access-Client-Secret: ${QP_CF_ACCESS_SECRET}"
  )
fi

if ! PAYLOAD="$(curl "${CURL_ARGS[@]}" "${BASE_CLEAN}/api/v1/overview" 2>/dev/null)"; then
  echo "QP: err | color=red"
  echo "---"
  echo "Failed to fetch ${BASE_CLEAN}/api/v1/overview | color=red"
  echo "Open Dashboard | href=${BASE_CLEAN}"
  echo "Refresh | refresh=true"
  exit 0
fi

QP_DASHBOARD_URL="$BASE_CLEAN" python3 - <<'PY' "$PAYLOAD"
import json
import os
import sys

raw = sys.argv[1] if len(sys.argv) > 1 else ""
dash_url = os.environ.get("QP_DASHBOARD_URL", "https://pulse.example.com")

try:
    data = json.loads(raw)
except Exception as exc:
    print("QP: parse err | color=red")
    print("---")
    print(f"Invalid JSON: {exc}")
    sys.exit(0)

servers = data.get("servers") or []
total = len(servers)
online = sum(1 for s in servers if s.get("status") == "online")
offline = sum(1 for s in servers if s.get("status") == "offline")
warn = sum(
    1
    for s in servers
    if s.get("status") == "online"
    and (
        (s.get("traffic_pct") or 0) >= 80
        or (s.get("resource_alert_mask") or 0) != 0
        or (s.get("days_until_expiry") is not None and s.get("days_until_expiry") <= 7)
    )
)

color = "#ef4444" if offline > 0 else ("#f59e0b" if warn > 0 else "#10b981")
dot = "●"
print(f"{dot} {online}/{total} | color={color} font=Menlo size=12")
print("---")
print(f"QuietPulse ({online}/{total} online) | href={dash_url}")
print("---")

def sort_key(s):
    st = s.get("status")
    rank = 0 if st == "offline" else (1 if (s.get("traffic_pct") or 0) >= 80 or (s.get("resource_alert_mask") or 0) else 2)
    return (rank, s.get("sort_order", 0), s.get("name", ""))

for s in sorted(servers, key=sort_key):
    name = str(s.get("name") or s.get("id") or "node").replace("|", "/")
    st = s.get("status") or "pending"
    if st == "offline":
        print(f"● {name} — OFFLINE | color=#ef4444 font=Menlo size=12 href={dash_url}")
        continue
    cpu = round(float(s.get("cpu_pct") or 0))
    mem_t = float(s.get("mem_total_bytes") or 0)
    mem_u = float(s.get("mem_used_bytes") or 0)
    mem = round((mem_u / mem_t) * 100) if mem_t > 0 else 0
    tr_pct = round(float(s.get("traffic_pct") or 0))
    temp = s.get("temp_c")
    temp_str = f" {temp:.0f}°C" if isinstance(temp, (int, float)) else ""
    exp = s.get("days_until_expiry")
    exp_str = f" · exp {exp}d" if isinstance(exp, int) and exp <= 14 else ""
    c = "#f59e0b" if (tr_pct >= 80 or (s.get("resource_alert_mask") or 0) != 0) else "#10b981"
    print(f"● {name}: CPU {cpu}% · RAM {mem}% · Traf {tr_pct}%{temp_str}{exp_str} | color={c} font=Menlo size=12 href={dash_url}")

print("---")
print(f"Open QuietPulse Dashboard | href={dash_url}")
print("Refresh Now | refresh=true")
PY
