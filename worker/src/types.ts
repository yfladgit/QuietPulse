export type BillingMode = "bidirectional" | "tx_only" | "max_dir";
export type BillingCycleType = "monthly" | "rolling_days";
export type ServerStatus = "pending" | "online" | "offline";
export type EventCategory =
  | "offline"
  | "recovery"
  | "jitter_healed"
  | "traffic"
  | "resource"
  | "expiry"
  | "reboot"
  | "system";
export type EventSeverity = "info" | "warn" | "critical" | "ok";

export interface DiskMountItem {
  path: string;
  used_bytes: number;
  total_bytes: number;
  inode_pct?: number;
  read_only?: boolean;
}

export interface ServerAlertOverrides {
  cpu_pct?: number | null;
  disk_pct?: number | null;
  swap_pct?: number | null;
  inode_pct?: number | null;
  rofs_enabled?: boolean | null;
  tcp_inuse?: number | null;
  tcp_tw?: number | null;
  oom_enabled?: boolean | null;
}

export interface BillingCycleHistoryRow {
  server_id: string;
  cycle_key: string;
  cycle_type: BillingCycleType;
  billing_mode: BillingMode;
  unit_base: number;
  quota_gb: number;
  rx_bytes: number;
  tx_bytes: number;
  billable_bytes: number;
  price_label: string;
  archived_at: number;
}

export interface SendEmailBinding {
  send(message: unknown): Promise<void>;
}

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SEND_EMAIL?: SendEmailBinding;

  // Secrets / Vars
  ADMIN_PASSWORD?: string;
  SESSION_SECRET?: string;

  ALERT_EMAIL_PROVIDER?: string; // cf_email | smtp | resend | brevo | console | none
  ALERT_EMAIL_FROM?: string;
  ALERT_EMAIL_TO?: string;
  ALERT_COOLDOWN_MINUTES?: string;
  SESSION_TTL_HOURS?: string;

  RESEND_API_KEY?: string;
  BREVO_API_KEY?: string;

  // Direct SMTP outbound via cloudflare:sockets (ports 465 / 587 / 2525)
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_SECURITY?: string; // tls | starttls
  SMTP_USER?: string;
  SMTP_PASS?: string;

  // Phase 2 multi-channel IM notifiers (Worker Secrets)
  WECOM_WEBHOOK_URL?: string;
  TG_BOT_TOKEN?: string;
  TG_CHAT_ID?: string;
  TG_API_BASE?: string;
  BARK_WEBHOOK_URL?: string;
  FEISHU_WEBHOOK_URL?: string;
  FEISHU_SIGN_SECRET?: string;
  DINGTALK_WEBHOOK_URL?: string;
  DINGTALK_SIGN_SECRET?: string;
  DISCORD_WEBHOOK_URL?: string;
  NTFY_TOPIC_URL?: string;
  NTFY_TOKEN?: string;
  CUSTOM_WEBHOOK_URL?: string;
  CUSTOM_WEBHOOK_HEADER_VALUE?: string;

  // Optional GitHub release base URL for binary download in install-agent.sh
  AGENT_RELEASE_BASE_URL?: string;
  // Optional: set "true" to edge-proxy /releases/* from pinned v<VERSION> GitHub Releases (when static assets absent)
  AGENT_RELEASE_EDGE_PROXY?: string;

  // Optional privacy/fork controls for on-demand & opt-in weekly upstream release checks
  UPDATE_CHECK_ENABLED?: string; // default enabled; set "false" to disable all GitHub checks
  UPDATE_CHECK_REPO?: string; // default "yfladgit/QuietPulse" (validated owner/repo)
}

export interface ServerRow {
  id: string;
  name: string;
  region_code: string;
  region_label: string;
  is_domestic: number;
  token_hash: string;
  token_hint: string;
  sort_order: number;
  primary_nic: string;

  billing_mode: BillingMode;
  billing_reset_day: number;
  billing_cycle_type?: BillingCycleType;
  billing_cycle_days?: number;
  billing_anchor_date?: string;
  monthly_quota_gb: number;
  traffic_unit_base?: number; // 1024 (GiB) | 1000 (decimal GB)
  billing_tz_offset_min?: number; // e.g. 480 (UTC+8), 0 (UTC), -300 (EST)
  exclude_from_total?: number; // 1 = exclude from top KPI total pool
  current_cycle_key: string;
  cycle_rx_bytes: number;
  cycle_tx_bytes: number;
  traffic_alert_level: number;

  expiry_date: string;
  price_label: string;
  expiry_alert_level: number;
  auto_renew?: number;
  auto_renew_months?: number;

  offline_threshold_sec: number;
  report_interval_sec: number;
  notes: string;
  tags_json?: string;
  alert_overrides_json?: string;

  status: ServerStatus;
  os_info: string;
  kernel_info: string;
  arch: string;
  cpu_cores: number;
  cpu_model?: string;
  virt_type?: string;
  agent_version?: string;
  boot_id: string;
  uptime_sec: number;
  cpu_pct: number;
  cpu_steal_pct?: number;
  cpu_iowait_pct?: number;
  cpu_high_streak?: number;
  tcp_high_streak?: number;
  resource_alert_mask?: number;
  resource_alert_state_json?: string;
  load_1: number;
  load_5: number;
  load_15?: number;
  mem_used_bytes: number;
  mem_total_bytes: number;
  swap_used_bytes: number;
  swap_total_bytes: number;
  disk_used_bytes: number;
  disk_total_bytes: number;
  disk_mounts_json?: string;
  disk_inode_pct?: number;
  disk_ro_mounts_json?: string;
  temp_c?: number | null;
  rx_rate_bps: number;
  tx_rate_bps: number;
  last_raw_rx_bytes: number;
  last_raw_tx_bytes: number;
  detected_nic: string;
  sparkline_json: string;

  muted_until?: number;
  notify_retry_at?: number;
  oom_kills?: number;
  tcp_inuse?: number;
  tcp_tw?: number;
  tcp_orphan?: number;

  last_seen_at: number;
  last_sample_ts?: number;
  nic_sample_ts: number | null;
  nic_boot_id: string;
  nic_uptime_sec: number;
  report_boot_cursors_json: string;
  report_revision: number;
  offline_since: number;
  offline_notified?: number;
  last_alert_at: number;
  created_at: number;
  updated_at: number;
}

export interface AgentSamplePoint {
  ts: number; // Unix seconds
  boot_id: string;
  uptime_sec: number;
  cpu_pct: number;
  cpu_steal_pct?: number;
  cpu_iowait_pct?: number;
  load_1: number;
  load_5?: number;
  load_15?: number;
  mem_used_bytes: number;
  mem_total_bytes: number;
  swap_used_bytes?: number;
  swap_total_bytes?: number;
  disk_used_bytes: number;
  disk_total_bytes: number;
  disk_mounts?: DiskMountItem[];
  disk_inode_pct?: number;
  disk_ro_mounts?: string[];
  temp_c?: number | null;
  rx_total_bytes: number;
  tx_total_bytes: number;
  rx_rate_bps?: number;
  tx_rate_bps?: number;
  nic?: string;
  nic_counters_valid?: boolean;
  oom_kills?: number;
  tcp_inuse?: number;
  tcp_tw?: number;
  tcp_orphan?: number;
}

export interface AgentReportPayload {
  os_info?: string;
  kernel_info?: string;
  arch?: string;
  cpu_cores?: number;
  cpu_model?: string;
  virt_type?: string;
  agent_version?: string;
  report_interval_sec?: number;
  request_ack?: boolean;
  sent_at?: number;
  sample?: AgentSamplePoint;
  samples?: AgentSamplePoint[];
}

export interface SparkPoint {
  t: number;
  c: number; // cpu_pct
  m: number; // mem_pct
  n: number; // combined network KB/s
}
