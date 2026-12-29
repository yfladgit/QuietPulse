export interface SparkPoint {
  t: number;
  c: number;
  m: number;
  n: number;
}

export interface DiskMountItem {
  path: string;
  used_bytes: number;
  total_bytes: number;
  inode_pct?: number;
  read_only?: boolean;
}

export interface ServerAlertOverrides {
  cpu_pct?: number;
  disk_pct?: number;
  swap_pct?: number;
  inode_pct?: number;
  tcp_inuse?: number;
  tcp_tw?: number;
  rofs_enabled?: boolean;
  oom_enabled?: boolean;
}

export interface BillingCycleHistoryItem {
  cycle_key: string;
  cycle_type?: string;
  billing_mode: string;
  unit_base: number;
  quota_gb: number;
  rx_bytes: number;
  tx_bytes: number;
  billable_bytes: number;
  price_label?: string;
  archived_at: number;
}

export interface ClientServer {
  id: string;
  name: string;
  region_code: string;
  region_label: string;
  is_domestic: boolean;
  token_hint: string;
  sort_order: number;
  primary_nic: string;
  billing_mode: "bidirectional" | "tx_only" | "max_dir";
  billing_reset_day: number;
  billing_cycle_type?: "monthly" | "rolling_days";
  billing_cycle_days?: number;
  billing_anchor_date?: string;
  monthly_quota_gb: number;
  traffic_unit_base?: 1000 | 1024;
  billing_tz_offset_min?: number;
  exclude_from_total?: boolean;
  cycle_key: string;
  cycle_rx_bytes: number;
  cycle_tx_bytes: number;
  cycle_billable_bytes: number;
  traffic_pct: number;
  days_until_reset: number;
  expiry_date: string;
  days_until_expiry: number | null;
  price_label: string;
  auto_renew?: boolean;
  auto_renew_months?: number;
  offline_threshold_sec: number;
  report_interval_sec: number;
  notes: string;
  tags?: string[];
  alert_overrides?: ServerAlertOverrides;
  muted_until?: number;
  status: "pending" | "online" | "offline";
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
  resource_alert_mask?: number;
  oom_kills?: number;
  tcp_inuse?: number;
  tcp_tw?: number;
  tcp_orphan?: number;
  load_1: number;
  load_5: number;
  load_15?: number;
  mem_used_bytes: number;
  mem_total_bytes: number;
  swap_used_bytes: number;
  swap_total_bytes: number;
  disk_used_bytes: number;
  disk_total_bytes: number;
  disk_inode_pct?: number;
  disk_ro_mounts?: string[];
  temp_c?: number | null;
  disk_mounts?: DiskMountItem[];
  rx_rate_bps: number;
  tx_rate_bps: number;
  detected_nic: string;
  sparkline: SparkPoint[];
  last_seen_at: number;
  offline_since: number;
}

export interface EventRecord {
  id: number;
  ts: number;
  server_id: string;
  server_name: string;
  category: string;
  severity: string;
  title: string;
  detail: string;
  notified: number;
  notify_channel: string;
}

export interface NotifySummary {
  provider: string;
  enabled: boolean;
  email_to: string;
  wecom_enabled?: boolean;
  telegram_enabled?: boolean;
  bark_enabled?: boolean;
  feishu_enabled?: boolean;
  dingtalk_enabled?: boolean;
  discord_enabled?: boolean;
  ntfy_enabled?: boolean;
  custom_webhook_enabled?: boolean;
  weekly_digest_enabled?: boolean;
  quiet_hours_enabled?: boolean;
  config_ready?: boolean;
  config_issue?: string;
}

export interface OverviewResponse {
  ok: boolean;
  server_time: number;
  worker_version?: string;
  custom_report_origin?: string;
  default_dev_password: boolean;
  servers: ClientServer[];
  recent_events?: EventRecord[];
  notify_summary: NotifySummary;
  d1_budget_estimate: {
    daily_writes: number;
    daily_writes_limit: number;
    writes_pct: number;
    daily_reads: number;
    daily_reads_limit: number;
    reads_pct: number;
    warning_level?: "ok" | "warn" | "critical";
    recommended_interval_sec?: number | null;
  };
}

export interface HistoryPoint {
  bucket_ts: number;
  cpu_avg: number;
  cpu_max: number;
  mem_avg: number;
  disk_pct: number;
  rx_rate_bps: number;
  tx_rate_bps: number;
  rx_bytes: number;
  tx_bytes: number;
}

export interface EnrollTokenItem {
  id: string;
  hint: string;
  preset_name: string;
  preset_tags?: string[];
  created_at: number;
  expires_at: number;
}

export type NotifyCredentialSource = "panel" | "env" | "none";

export type ExtraVaultChannelKey =
  | "bark"
  | "feishu"
  | "dingtalk"
  | "discord"
  | "ntfy"
  | "custom_webhook";

export interface ExtraChannelBindingStatus {
  configured: boolean;
  source: NotifyCredentialSource;
  hint: string;
  has_env: boolean;
  decrypt_error: boolean;
  has_secret: boolean;
  secret_source: NotifyCredentialSource;
  secret_hint: string;
  secret_has_env: boolean;
  secret_decrypt_error: boolean;
}

export interface NotifyBindings {
  has_cf_send_email: boolean;
  has_smtp?: boolean;
  has_smtp_pass?: boolean;
  smtp_pass_source?: NotifyCredentialSource;
  smtp_pass_hint?: string;
  smtp_pass_has_env?: boolean;
  smtp_pass_decrypt_error?: boolean;
  smtp_has_env_host?: boolean;
  smtp_has_env_user?: boolean;
  has_resend_key: boolean;
  has_brevo_key: boolean;
  has_wecom: boolean;
  wecom_source?: NotifyCredentialSource;
  wecom_hint?: string;
  wecom_has_env?: boolean;
  wecom_decrypt_error?: boolean;
  has_telegram: boolean;
  has_tg_token?: boolean;
  has_tg_chat_id?: boolean;
  tg_token_source?: NotifyCredentialSource;
  tg_token_hint?: string;
  tg_token_has_env?: boolean;
  tg_token_decrypt_error?: boolean;
  tg_chat_id_source?: NotifyCredentialSource;
  tg_chat_id_has_env?: boolean;
  tg_api_base_source?: "panel" | "env" | "default";
  extra_channels?: Record<ExtraVaultChannelKey, ExtraChannelBindingStatus>;
}

export interface CronHealthInfo {
  last_hourly_rollup: number;
  last_hourly_updated_at: number;
  last_daily_maint: string;
  last_daily_updated_at: number;
  last_weekly_digest?: string;
  last_weekly_updated_at?: number;
}

export interface PasskeyPublicItem {
  id: string;
  hint: string;
  alg: number;
  label: string;
  created_at: number;
  last_used_at: number;
}

export interface ReadOnlyTokenItem {
  id: string;
  label: string;
  hint: string;
  include_notes: boolean;
  allowed_server_ids?: string[];
  created_at: number;
  expires_at?: number | null;
}

export interface CfUsagePublicConfig {
  enabled: boolean;
  accountId: string;
  databaseId: string;
  scriptName: string;
  has_token: boolean;
  token_hint: string;
  token_decrypt_error: boolean;
}

export interface CfUsageMetrics {
  date_utc: string;
  fetched_at: number;
  cached: boolean;
  d1_rows_read: number;
  d1_rows_read_limit: number;
  d1_reads_pct: number;
  d1_rows_written: number;
  d1_rows_written_limit: number;
  d1_writes_pct: number;
  d1_read_queries: number;
  d1_write_queries: number;
  worker_requests: number;
  worker_requests_limit: number;
  worker_requests_pct: number;
  worker_errors: number;
}

export interface CfUsageResponse {
  ok: boolean;
  enabled: boolean;
  configured: boolean;
  config: CfUsagePublicConfig;
  usage: CfUsageMetrics | null;
  error?: string;
}

export interface ProjectMeta {
  update_check_enabled: boolean;
  repo: string;
  repo_url: string;
  releases_url: string;
  docs_url: string;
  license: string;
}

export interface UpdateCheckResponse {
  ok: boolean;
  enabled: boolean;
  repo: string;
  repo_url: string;
  releases_url: string;
  docs_url: string;
  current_version: string;
  latest_version: string;
  latest_tag: string;
  update_available: boolean;
  published_at: string;
  release_url: string;
  release_name: string;
  summary_lines: string[];
  checked_at: number;
  cached: boolean;
  error?: string;
}

export interface SettingsResponse {

  ok: boolean;
  worker_version?: string;
  project?: ProjectMeta;
  notify: {
    provider: string;
    emailFrom: string;
    emailTo: string;
    emailTemplate?: "card_html" | "plain_standard" | "plain_compact";
    smtpHost?: string;
    smtpPort?: number;
    smtpSecurity?: "tls" | "starttls";
    smtpUser?: string;
    enabled: boolean;
    alertLocale?: "zh" | "en";
    wecomEnabled?: boolean;
    telegramEnabled?: boolean;
    tgChatId?: string;
    tgApiBase?: string;
    barkEnabled?: boolean;
    feishuEnabled?: boolean;
    dingtalkEnabled?: boolean;
    discordEnabled?: boolean;
    ntfyEnabled?: boolean;
    customWebhookEnabled?: boolean;
    customWebhookContentType?: "application/json" | "application/x-www-form-urlencoded";
    customWebhookBodyTemplate?: string;
    customWebhookHeaderName?: string;
    weeklyDigestEnabled?: boolean;
    weeklyDigestCheckUpdates?: boolean;
    resourceAlertsEnabled?: boolean;
    cpuAlertPct?: number;
    cpuAlertMinutes?: number;
    diskAlertPct?: number;
    swapAlertPct?: number;
    inodeAlertPct?: number;
    tcpInuseAlertThreshold?: number;
    tcpTwAlertThreshold?: number;
    quietHoursEnabled?: boolean;
    quietHoursStart?: string;
    quietHoursEnd?: string;
    quietHoursTzOffsetMin?: number;
    quietHoursAllowCritical?: boolean;
    customReportOrigin?: string;
  };
  notify_status?: {
    ready: boolean;
    issue: string;
  };
  bindings?: NotifyBindings;
  cron_health?: CronHealthInfo;
}
