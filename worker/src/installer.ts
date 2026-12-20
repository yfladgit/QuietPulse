import type { Env } from "./types";

/**
 * Generates the read-only Linux agent installer script served at GET /install-agent.sh.
 * Supports:
 *  - Manual per-node token mode: --token <per-node-token>
 *  - Single-use burn-after-use auto-enroll mode: --enroll-key <qpe_...>
 *  - In-place binary & sandbox upgrade mode: --upgrade-only (preserves /etc/quietpulse/agent.env)
 *  - Systemd (auto-detects unprivileged LXC/Podman lacking CAP_SYS_ADMIN) and OpenRC (Alpine Linux)
 *  - Cloudflare Access Service Token headers (--cf-access-id / --cf-access-secret)
 *  - Explicit IPv4/IPv6 stack selection (--ip-family auto|v4|v6) & container cgroup CPU accounting (--cgroup-cpu)
 * Enforces QuietPulse safety redlines:
 *  - Zero inbound ports, zero WebSSH, zero remote command execution, zero auto-update
 *  - Zero third-party IP/Geo lookups (domestic/overseas & region detected by your CF Worker)
 *  - Dedicated unprivileged user `qpagent` + strict systemd sandbox (MemoryMax=32M, ProtectSystem=strict)
 *  - Fail-closed ELF magic + e_machine arch + SHA-256 verification before replacing the agent binary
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
# QuietPulse Read-Only Agent Installer (Zero-RCE / Zero-Inbound / Sandboxed)
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:\${PATH:-}"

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
CF_ACCESS_ID=""
CF_ACCESS_SECRET=""
IP_FAMILY=""
CGROUP_CPU=""
CGROUP_CPU_EXPLICIT=0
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
    --cf-access-id) CF_ACCESS_ID="$2"; shift 2 ;;
    --cf-access-secret) CF_ACCESS_SECRET="$2"; shift 2 ;;
    --ip-family) IP_FAMILY="$2"; shift 2 ;;
    --cgroup-cpu) CGROUP_CPU="1"; CGROUP_CPU_EXPLICIT=1; shift ;;
    --no-cgroup-cpu) CGROUP_CPU="0"; CGROUP_CPU_EXPLICIT=1; shift ;;
    --release-base) RELEASE_BASE="$2"; shift 2 ;;
    --binary) BINARY_PATH="$2"; shift 2 ;;
    --skip-checksum) SKIP_CHECKSUM=1; shift ;;
    --upgrade-only) UPGRADE_ONLY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "[QuietPulse] Unknown flag: $1" >&2; exit 1 ;;
  esac
done

if [[ -n "$IP_FAMILY" && "$IP_FAMILY" != "auto" && "$IP_FAMILY" != "v4" && "$IP_FAMILY" != "v6" ]]; then
  echo "[QuietPulse] Error: --ip-family must be one of auto, v4, v6." >&2
  exit 1
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "[QuietPulse] Please run as root (sudo)." >&2
  exit 1
fi

detect_init() {
  if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
    echo "systemd"
  elif command -v rc-service >/dev/null 2>&1 && [[ -d /etc/init.d ]]; then
    echo "openrc"
  else
    echo "none"
  fi
}

INIT_SYSTEM="$(detect_init)"

if [[ "$UNINSTALL" -eq 1 ]]; then
  if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
    systemctl disable --now qp-agent.service 2>/dev/null || true
  fi
  if command -v rc-service >/dev/null 2>&1; then
    rc-service qp-agent stop 2>/dev/null || true
    rc-update del qp-agent default 2>/dev/null || true
  fi
  rm -f /etc/systemd/system/qp-agent.service /etc/init.d/qp-agent /usr/local/bin/qp-agent
  rm -rf /etc/quietpulse
  if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
    systemctl daemon-reload 2>/dev/null || true
  fi
  echo "[QuietPulse] Agent uninstalled cleanly."
  exit 0
fi

if [[ "$INIT_SYSTEM" == "none" ]]; then
  echo "[QuietPulse] Error: no supported running init system detected (systemd or OpenRC required)." >&2
  exit 1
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
  NOLOGIN_SHELL="/usr/sbin/nologin"
  [[ -x "$NOLOGIN_SHELL" ]] || NOLOGIN_SHELL="/sbin/nologin"
  [[ -x "$NOLOGIN_SHELL" ]] || NOLOGIN_SHELL="/bin/false"
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --no-create-home --shell "$NOLOGIN_SHELL" qpagent
  elif command -v adduser >/dev/null 2>&1; then
    addgroup -S qpagent 2>/dev/null || true
    adduser -S -D -H -G qpagent -s "$NOLOGIN_SHELL" qpagent
  else
    echo "[QuietPulse] Error: neither useradd nor adduser is available to create qpagent user." >&2
    exit 1
  fi
fi

install -d -m 0750 -o root -g qpagent /etc/quietpulse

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

# Preload existing Cloudflare Access Service Token if not overridden on CLI so downloads/enroll work behind CF Access
if [[ -z "$CF_ACCESS_ID" ]]; then
  CF_ACCESS_ID="$(read_existing_env QP_CF_ACCESS_CLIENT_ID)"
fi
if [[ -z "$CF_ACCESS_SECRET" ]]; then
  CF_ACCESS_SECRET="$(read_existing_env QP_CF_ACCESS_CLIENT_SECRET)"
fi

CURL_AUTH_ARGS=()
if [[ -n "$CF_ACCESS_ID" && -n "$CF_ACCESS_SECRET" ]]; then
  CURL_AUTH_ARGS=(-H "CF-Access-Client-Id: $(env_clean "$CF_ACCESS_ID")" -H "CF-Access-Client-Secret: $(env_clean "$CF_ACCESS_SECRET")")
fi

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

verify_elf_binary() {
  local file="$1"
  local expected_arch="$2"
  if command -v od >/dev/null 2>&1; then
    local magic elf_class elf_machine expected_machine
    magic="$(od -An -tx1 -N4 "$file" | tr -d ' \\t\\r\\n')"
    if [[ "$magic" != "7f454c46" ]]; then
      echo "[QuietPulse] Error: file is not a valid Linux ELF binary (magic=\${magic:-empty})." >&2
      return 1
    fi
    elf_class="$(od -An -tx1 -j4 -N1 "$file" | tr -d ' \\t\\r\\n')"
    if [[ "$elf_class" != "02" ]]; then
      echo "[QuietPulse] Error: ELF binary is not 64-bit (class=\${elf_class:-empty})." >&2
      return 1
    fi
    elf_machine="$(od -An -tx1 -j18 -N2 "$file" | tr -d ' \\t\\r\\n')"
    case "$expected_arch" in
      amd64) expected_machine="3e00" ;;
      arm64) expected_machine="b700" ;;
      *) expected_machine="" ;;
    esac
    if [[ -n "$expected_machine" && "$elf_machine" != "$expected_machine" ]]; then
      echo "[QuietPulse] Error: ELF architecture mismatch for \${expected_arch} (expected e_machine=\${expected_machine}, got \${elf_machine:-empty})." >&2
      return 1
    fi
  else
    if [[ "$(head -c 4 "$file" | tr -d '\\0')" != $'\\x7fELF' ]]; then
      echo "[QuietPulse] Error: file is not a valid Linux ELF binary." >&2
      return 1
    fi
  fi
  return 0
}

# Download and verify binary BEFORE burning a single-use enroll key so transient errors never waste it
install -d -m 0755 /usr/local/bin
if [[ -n "$BINARY_PATH" ]]; then
  if [[ ! -f "$BINARY_PATH" ]]; then
    echo "[QuietPulse] Error: --binary file not found: \${BINARY_PATH}" >&2
    exit 1
  fi
  verify_elf_binary "$BINARY_PATH" "$ARCH"
  install -m 0755 "$BINARY_PATH" /usr/local/bin/qp-agent
else
  BIN_NAME="qp-agent-linux-\${ARCH}"
  BIN_URL="\${RELEASE_BASE%/}/\${BIN_NAME}"
  SUMS_URL="\${RELEASE_BASE%/}/SHA256SUMS.txt"
  TMP_BIN="$(mktemp /usr/local/bin/.qp-agent.XXXXXX)"

  echo "[QuietPulse] Downloading static agent binary (\${ARCH}) from \${BIN_URL} ..."
  if ! curl -fsSL --retry 3 --retry-delay 2 --retry-connrefused --connect-timeout 10 --max-time 60 \\
    \${CURL_AUTH_ARGS[@]+"\${CURL_AUTH_ARGS[@]}"} \\
    "$BIN_URL" -o "$TMP_BIN"; then
    echo "[QuietPulse] Error: failed to download \${BIN_URL}. Ensure qp-agent binaries are placed in worker/public/releases/ before 'pnpm run deploy', or set AGENT_RELEASE_BASE_URL in wrangler.jsonc." >&2
    exit 1
  fi

  # Verify ELF header & target architecture so HTML error pages or wrong-arch builds can never overwrite the binary
  verify_elf_binary "$TMP_BIN" "$ARCH"

  # Fail-closed SHA-256 verification (override only with explicit --skip-checksum)
  if [[ "$SKIP_CHECKSUM" -eq 1 ]]; then
    echo "[QuietPulse] Warning: --skip-checksum enabled; skipping SHA-256 verification." >&2
  else
    if ! SUMS_CONTENT="$(curl -fsSL --retry 3 --retry-delay 2 --retry-connrefused --connect-timeout 10 --max-time 20 \${CURL_AUTH_ARGS[@]+"\${CURL_AUTH_ARGS[@]}"} "$SUMS_URL")"; then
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
      \${CURL_AUTH_ARGS[@]+"\${CURL_AUTH_ARGS[@]}"} \\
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
  if [[ -z "$IP_FAMILY" ]]; then
    IP_FAMILY="$(read_existing_env QP_IP_FAMILY)"
  fi
  if [[ "$CGROUP_CPU_EXPLICIT" -eq 0 && -z "$CGROUP_CPU" ]]; then
    CGROUP_CPU="$(read_existing_env QP_CGROUP_CPU)"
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
      if [[ -n "$CF_ACCESS_ID" && -n "$CF_ACCESS_SECRET" ]]; then
        printf 'QP_CF_ACCESS_CLIENT_ID=%s\\n' "$(env_clean "$CF_ACCESS_ID")"
        printf 'QP_CF_ACCESS_CLIENT_SECRET=%s\\n' "$(env_clean "$CF_ACCESS_SECRET")"
      fi
      if [[ -n "$IP_FAMILY" && "$IP_FAMILY" != "auto" ]]; then
        printf 'QP_IP_FAMILY=%s\\n' "$(env_clean "$IP_FAMILY")"
      fi
      if [[ "$CGROUP_CPU" == "1" || "$CGROUP_CPU" == "true" ]]; then
        printf 'QP_CGROUP_CPU=1\\n'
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

has_cap_sys_admin() {
  local hex low8
  hex="$(awk '/^CapEff:/ {print $2; exit}' /proc/self/status 2>/dev/null || true)"
  if [[ -z "$hex" || ! "$hex" =~ ^[0-9a-fA-F]+$ ]]; then
    return 0
  fi
  if [[ "\${#hex}" -gt 8 ]]; then
    low8="\${hex: -8}"
  else
    low8="$hex"
  fi
  if (( (16#\${low8} & 0x200000) != 0 )); then
    return 0
  fi
  return 1
}

if [[ "$INIT_SYSTEM" == "systemd" ]]; then
  if has_cap_sys_admin; then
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
  else
    echo "[QuietPulse] Unprivileged container detected (no CAP_SYS_ADMIN): applying container-compatible systemd unit (avoiding 226/NAMESPACE)."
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

# Container-compatible least-privilege systemd profile (no mount-namespace directives requiring CAP_SYS_ADMIN)
NoNewPrivileges=yes
MemoryMax=32M
CPUQuota=5%

[Install]
WantedBy=multi-user.target
EOF
  fi

  systemctl daemon-reload
  systemctl enable qp-agent.service
  systemctl restart qp-agent.service
  echo "[QuietPulse] Agent installed/restarted in systemd read-only sandbox (zero inbound ports)."
  systemctl status qp-agent.service --no-pager -n 5 || true
elif [[ "$INIT_SYSTEM" == "openrc" ]]; then
  cat > /etc/init.d/qp-agent <<'EOF'
#!/sbin/openrc-run

name="qp-agent"
description="QuietPulse Silent Read-Only Telemetry Agent"
command="/usr/local/bin/qp-agent"
command_user="qpagent:qpagent"
command_background="yes"
pidfile="/run/\${RC_SVCNAME}.pid"

depend() {
  need net
  after firewall
}

start_pre() {
  export GOMEMLIMIT="16MiB"
  if [ -r /etc/quietpulse/agent.env ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        ""|\\#*) continue ;;
        *=*)
          key="\${line%%=*}"
          val="\${line#*=}"
          case "$key" in
            QP_[A-Z0-9_]*) export "\${key}=\${val}" ;;
          esac
          ;;
      esac
    done < /etc/quietpulse/agent.env
  fi
}
EOF
  chmod 0755 /etc/init.d/qp-agent
  rc-update add qp-agent default >/dev/null 2>&1 || true
  rc-service qp-agent restart
  echo "[QuietPulse] Agent installed/restarted under OpenRC as unprivileged user qpagent (zero inbound ports)."
  rc-service qp-agent status || true
fi
`;
}
