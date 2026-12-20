import type { Env } from "./types";

/**
 * Generates the read-only Linux systemd agent installer script served at GET /install-agent.sh.
 * Supports:
 *  - Manual per-node token mode: --token <per-node-token>
 *  - Single-use burn-after-use auto-enroll mode: --enroll-key <qpe_...>
 *  - In-place binary & sandbox upgrade mode: --upgrade-only (preserves /etc/quietpulse/agent.env)
 * Enforces QuietPulse safety redlines:
 *  - Zero inbound ports, zero WebSSH, zero remote command execution, zero auto-update
 *  - Zero third-party IP/Geo lookups (domestic/overseas & region detected by your CF Worker)
 *  - Dedicated unprivileged user `qpagent` + strict systemd sandbox (MemoryMax=32M, ProtectSystem=strict)
 *  - Fail-closed ELF + SHA-256 verification before replacing the agent binary
 */
function sanitizeShellUrl(raw: string, fallback: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed || /[\s"'`$\\]/.test(trimmed)) return fallback;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" && u.protocol !== "http:") return fallback;
    if (u.username || u.password || u.search || u.hash) return fallback;
    return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
  } catch {
    return fallback;
  }
}

export function buildAgentInstallScript(originUrl: string, env: Env): string {
  const baseOrigin = sanitizeShellUrl(originUrl, "https://pulse.example.com");
  const defaultReleaseBase = sanitizeShellUrl(
    env.AGENT_RELEASE_BASE_URL || "",
    `${baseOrigin}/releases`
  );

  return `#!/usr/bin/env bash
# QuietPulse Read-Only Agent Installer (Zero-RCE / Zero-Inbound / Systemd Sandboxed)
set -euo pipefail

ORIGIN="${baseOrigin}"
ENDPOINT="${baseOrigin}/api/v1/report"
ENROLL_URL="${baseOrigin}/api/v1/enroll"
TOKEN=""
ENROLL_KEY=""
NODE_NAME=""
INTERVAL="60s"
BUFFER_POINTS="120"
IFACE=""
IFACE_EXPLICIT=0
DISK_PATH=""
RESOLVE_IP=""
RELEASE_BASE="${defaultReleaseBase}"
BINARY_PATH=""
SKIP_CHECKSUM=0
UPGRADE_ONLY=0
UNINSTALL=0

TMP_BIN=""
TMP_ENV=""
cleanup() {
  rm -f "\${TMP_BIN:-}" "\${TMP_ENV:-}"
}
trap cleanup EXIT

while [[ $# -gt 0 ]]; do
  case "$1" in
    --endpoint) ENDPOINT="$2"; shift 2 ;;
    --enroll-url) ENROLL_URL="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --enroll-key) ENROLL_KEY="$2"; shift 2 ;;
    --name) NODE_NAME="$2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --buffer-points) BUFFER_POINTS="$2"; shift 2 ;;
    --iface) IFACE="$2"; IFACE_EXPLICIT=1; shift 2 ;;
    --disk-path) DISK_PATH="$2"; shift 2 ;;
    --resolve-ip) RESOLVE_IP="$2"; shift 2 ;;
    --release-base) RELEASE_BASE="$2"; shift 2 ;;
    --binary) BINARY_PATH="$2"; shift 2 ;;
    --skip-checksum) SKIP_CHECKSUM=1; shift ;;
    --upgrade-only) UPGRADE_ONLY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "[QuietPulse] Unknown flag: $1" >&2; exit 1 ;;
  esac
done

if [[ "$(id -u)" -ne 0 ]]; then
  echo "[QuietPulse] Please run as root (sudo)." >&2
  exit 1
fi

if [[ "$UNINSTALL" -eq 1 ]]; then
  systemctl disable --now qp-agent.service 2>/dev/null || true
  rm -f /etc/systemd/system/qp-agent.service /usr/local/bin/qp-agent
  rm -rf /etc/quietpulse
  systemctl daemon-reload
  echo "[QuietPulse] Agent uninstalled cleanly."
  exit 0
fi

if [[ "$UPGRADE_ONLY" -eq 1 ]]; then
  if [[ ! -f /etc/quietpulse/agent.env ]]; then
    echo "[QuietPulse] Error: /etc/quietpulse/agent.env not found; cannot run --upgrade-only on an uninstalled host." >&2
    exit 1
  fi
elif [[ -z "$TOKEN" && -z "$ENROLL_KEY" ]]; then
  echo "[QuietPulse] Error: either --token <per-node-token>, --enroll-key <single-use-key>, or --upgrade-only is required." >&2
  exit 1
fi

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "[QuietPulse] Unsupported architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

if ! id -u qpagent >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin qpagent
fi

install -d -m 0750 -o root -g qpagent /etc/quietpulse

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    return 1
  fi
}

# Download and verify binary BEFORE burning a single-use enroll key so transient errors never waste it
install -d -m 0755 /usr/local/bin
if [[ -n "$BINARY_PATH" ]]; then
  if [[ ! -f "$BINARY_PATH" ]]; then
    echo "[QuietPulse] Error: --binary file not found: \${BINARY_PATH}" >&2
    exit 1
  fi
  install -m 0755 "$BINARY_PATH" /usr/local/bin/qp-agent
else
  BIN_NAME="qp-agent-linux-\${ARCH}"
  BIN_URL="\${RELEASE_BASE%/}/\${BIN_NAME}"
  SUMS_URL="\${RELEASE_BASE%/}/SHA256SUMS.txt"
  TMP_BIN="$(mktemp /usr/local/bin/.qp-agent.XXXXXX)"

  echo "[QuietPulse] Downloading static agent binary (\${ARCH}) from \${BIN_URL} ..."
  curl -fsSL --connect-timeout 10 --max-time 60 "$BIN_URL" -o "$TMP_BIN"

  # Verify ELF header so HTML error pages / captive portals can never overwrite the binary
  if [[ "$(head -c 4 "$TMP_BIN" | tr -d '\\0')" != $'\\x7fELF' ]]; then
    echo "[QuietPulse] Error: downloaded file is not a valid Linux ELF binary." >&2
    exit 1
  fi

  # Fail-closed SHA-256 verification (override only with explicit --skip-checksum)
  if [[ "$SKIP_CHECKSUM" -eq 1 ]]; then
    echo "[QuietPulse] Warning: --skip-checksum enabled; skipping SHA-256 verification." >&2
  else
    if ! SUMS_CONTENT="$(curl -fsSL --connect-timeout 10 --max-time 20 "$SUMS_URL")"; then
      echo "[QuietPulse] Error: failed to download \${SUMS_URL} for SHA-256 verification (pass --skip-checksum only if you accept unverified binaries)." >&2
      exit 1
    fi
    EXPECTED_SHA="$(printf '%s\\n' "$SUMS_CONTENT" | awk -v f="$BIN_NAME" '$2 == f || $2 == "*"f {print tolower($1); exit}')"
    if ! [[ "$EXPECTED_SHA" =~ ^[0-9a-f]{64}$ ]]; then
      echo "[QuietPulse] Error: SHA256SUMS.txt does not contain a valid 64-hex digest for \${BIN_NAME}." >&2
      exit 1
    fi
    if ! ACTUAL_SHA="$(compute_sha256 "$TMP_BIN")" || ! [[ "$ACTUAL_SHA" =~ ^[0-9a-f]{64}$ ]]; then
      echo "[QuietPulse] Error: no SHA-256 tool found (need sha256sum, shasum, or openssl); aborting to keep existing binary safe." >&2
      exit 1
    fi
    if [[ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]]; then
      echo "[QuietPulse] Error: SHA-256 mismatch for \${BIN_NAME} (expected \${EXPECTED_SHA}, got \${ACTUAL_SHA})." >&2
      exit 1
    fi
    echo "[QuietPulse] Verified binary SHA-256 (\${ACTUAL_SHA:0:12}...)."
  fi

  chmod 0755 "$TMP_BIN"
  mv "$TMP_BIN" /usr/local/bin/qp-agent
  TMP_BIN=""
fi

env_clean() {
  printf '%s' "$1" | tr -d '\\r\\n'
}

json_clean() {
  printf '%s' "$1" | tr '\\r\\n\\t' '   ' | sed 's/["\\\\]//g'
}

read_existing_env() {
  local key="$1"
  local file="/etc/quietpulse/agent.env"
  [[ -r "$file" ]] || return 0
  awk -F= -v k="$key" '$1 == k {sub(/^[^=]*=/, ""); print; exit}' "$file" | tr -d '\\r\\n'
}

if [[ "$UPGRADE_ONLY" -eq 0 ]]; then
  if [[ -n "$ENROLL_KEY" ]]; then
    HOST_NAME="$(hostname -s 2>/dev/null || hostname 2>/dev/null || cat /etc/hostname 2>/dev/null || echo linux-node)"
    OS_INFO="Linux"
    if [[ -r /etc/os-release ]]; then
      OS_LINE="$(grep -m1 '^PRETTY_NAME=' /etc/os-release 2>/dev/null || true)"
      if [[ -n "$OS_LINE" ]]; then
        OS_INFO="\${OS_LINE#PRETTY_NAME=}"
        OS_INFO="\${OS_INFO#\\"}"
        OS_INFO="\${OS_INFO%\\"}"
        OS_INFO="\${OS_INFO#\\'}"
        OS_INFO="\${OS_INFO%\\'}"
      fi
    fi
    KERNEL_INFO="$(uname -r 2>/dev/null || echo unknown)"
    CPU_CORES="$(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null || echo 1)"
    if ! [[ "$CPU_CORES" =~ ^[0-9]+$ ]]; then
      CPU_CORES=1
    fi
    INTERVAL_SEC="\${INTERVAL%s}"
    if ! [[ "$INTERVAL_SEC" =~ ^[0-9]+$ ]]; then
      INTERVAL_SEC=60
    fi

    PAYLOAD="$(printf '{"hostname":"%s","name":"%s","os_info":"%s","kernel_info":"%s","arch":"%s","cpu_cores":%s,"primary_nic":"%s","report_interval_sec":%s}' \\
      "$(json_clean "$HOST_NAME")" \\
      "$(json_clean "$NODE_NAME")" \\
      "$(json_clean "$OS_INFO")" \\
      "$(json_clean "$KERNEL_INFO")" \\
      "$(json_clean "$ARCH")" \\
      "$CPU_CORES" \\
      "$(json_clean "$IFACE")" \\
      "$INTERVAL_SEC")"

    echo "[QuietPulse] Enrolling node with single-use key at \${ENROLL_URL} ..."
    RESP_WITH_CODE="$(curl -sS --connect-timeout 10 --max-time 20 -w "\\n%{http_code}" \\
      -X POST \\
      -H "Content-Type: application/json" \\
      -H "Authorization: Bearer \${ENROLL_KEY}" \\
      -d "$PAYLOAD" \\
      "$ENROLL_URL")"

    HTTP_CODE="$(printf '%s\\n' "$RESP_WITH_CODE" | tail -n1)"
    RESP_BODY="$(printf '%s\\n' "$RESP_WITH_CODE" | sed '$d')"

    # Never keep single-use enroll key in memory or write it to disk
    ENROLL_KEY=""

    if [[ "$HTTP_CODE" -lt 200 || "$HTTP_CODE" -ge 300 ]]; then
      echo "[QuietPulse] Enrollment failed (HTTP \${HTTP_CODE}): \${RESP_BODY}" >&2
      exit 1
    fi

    TOKEN="$(printf '%s\\n' "$RESP_BODY" | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')"
    ENROLLED_NAME="$(printf '%s\\n' "$RESP_BODY" | sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')"
    ENROLLED_REGION="$(printf '%s\\n' "$RESP_BODY" | sed -n 's/.*"region_code"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')"
    ENROLLED_LABEL="$(printf '%s\\n' "$RESP_BODY" | sed -n 's/.*"region_label"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')"
    ENROLLED_DOMESTIC="$(printf '%s\\n' "$RESP_BODY" | sed -n 's/.*"is_domestic"[[:space:]]*:[[:space:]]*\\(true\\|false\\).*/\\1/p')"
    ENROLLED_THRESH="$(printf '%s\\n' "$RESP_BODY" | sed -n 's/.*"offline_threshold_sec"[[:space:]]*:[[:space:]]*\\([0-9]*\\).*/\\1/p')"

    if [[ -z "$TOKEN" ]]; then
      echo "[QuietPulse] Enrollment response missing per-node token: \${RESP_BODY}" >&2
      exit 1
    fi

    GROUP_TEXT="海外节点"
    if [[ "$ENROLLED_DOMESTIC" == "true" ]]; then
      GROUP_TEXT="国内节点"
    fi
    THRESH_MIN="$(( \${ENROLLED_THRESH:-180} / 60 ))"
    echo "[QuietPulse] Enrolled '\${ENROLLED_NAME}' (\${GROUP_TEXT} · \${ENROLLED_REGION} \${ENROLLED_LABEL} · 推荐离线阈值 \${THRESH_MIN}m)."
    echo "[QuietPulse] Single-use enroll key burned immediately; isolated per-node token written to /etc/quietpulse/agent.env."
  fi

  # Preserve host-specific overrides across token rotations and re-installs
  if [[ -z "$RESOLVE_IP" ]]; then
    RESOLVE_IP="$(read_existing_env QP_RESOLVE_IP)"
  fi
  if [[ -z "$DISK_PATH" ]]; then
    DISK_PATH="$(read_existing_env QP_DISK_PATH)"
  fi
  if [[ "$IFACE_EXPLICIT" -eq 0 && -z "$IFACE" ]]; then
    IFACE="$(read_existing_env QP_IFACE)"
  fi

  # Atomic write under restricted umask so credentials are never world-readable (zero 0644 window)
  TMP_ENV="$(mktemp /etc/quietpulse/.agent.env.XXXXXX)"
  (
    umask 0027
    {
      printf 'QP_ENDPOINT=%s\\n' "$(env_clean "$ENDPOINT")"
      printf 'QP_TOKEN=%s\\n' "$(env_clean "$TOKEN")"
      printf 'QP_INTERVAL=%s\\n' "$(env_clean "$INTERVAL")"
      printf 'QP_BUFFER_POINTS=%s\\n' "$(env_clean "$BUFFER_POINTS")"
      printf 'QP_IFACE=%s\\n' "$(env_clean "$IFACE")"
      if [[ -n "$DISK_PATH" ]]; then
        printf 'QP_DISK_PATH=%s\\n' "$(env_clean "$DISK_PATH")"
      fi
      if [[ -n "$RESOLVE_IP" ]]; then
        printf 'QP_RESOLVE_IP=%s\\n' "$(env_clean "$RESOLVE_IP")"
      fi
    } > "$TMP_ENV"
  )
  chown root:qpagent "$TMP_ENV"
  chmod 0640 "$TMP_ENV"
  mv "$TMP_ENV" /etc/quietpulse/agent.env
  TMP_ENV=""
else
  echo "[QuietPulse] --upgrade-only mode: preserved existing /etc/quietpulse/agent.env untouched."
fi

cat > /etc/systemd/system/qp-agent.service <<'EOF'
[Unit]
Description=QuietPulse Silent Read-Only Telemetry Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=qpagent
Group=qpagent
Environment=GOMEMLIMIT=16MiB
EnvironmentFile=/etc/quietpulse/agent.env
ExecStart=/usr/local/bin/qp-agent
Restart=always
RestartSec=15s

# Hardened read-only systemd sandbox (zero privilege escalation, bounded RAM/CPU)
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
ProtectHostname=yes
ProtectClock=yes
RestrictRealtime=yes
RestrictNamespaces=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK AF_UNIX
MemoryMax=32M
CPUQuota=5%

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable qp-agent.service
systemctl restart qp-agent.service
echo "[QuietPulse] Agent installed/restarted in read-only sandbox (zero inbound ports)."
systemctl status qp-agent.service --no-pager -n 5 || true
`;
}
