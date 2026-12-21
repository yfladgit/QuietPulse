export type UiLocale = "zh" | "en";

const LANG_STORAGE_KEY = "qp-ui-lang";

let activeLocale: UiLocale = detectInitialLocale();

function detectInitialLocale(): UiLocale {
  try {
    const params = new URLSearchParams(window.location.search);
    const qLang = (params.get("lang") || "").trim().toLowerCase();
    if (qLang === "en" || qLang.startsWith("en-")) return "en";
    if (qLang === "zh" || qLang.startsWith("zh-")) return "zh";
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === "en" || saved === "zh") return saved;
    const nav = (navigator.language || "").toLowerCase();
    if (nav && !nav.startsWith("zh")) return "en";
  } catch {
    // ignore storage/URL errors
  }
  return "zh";
}

export function getLocale(): UiLocale {
  return activeLocale;
}

export function isEn(): boolean {
  return activeLocale === "en";
}

export function tr(zh: string, en: string): string {
  return activeLocale === "en" ? en : zh;
}

export function setLocaleChoice(loc: UiLocale): void {
  activeLocale = loc;
  try {
    localStorage.setItem(LANG_STORAGE_KEY, loc);
  } catch {
    // ignore
  }
  applyStaticDomTranslations(loc);
}

interface DomTextEntry {
  zh: string;
  en: string;
}

const STATIC_ID_HTML: Record<string, DomTextEntry> = {
  "auth-subtitle": {
    zh: "Cloudflare Edge · 零远控静默服务器探针",
    en: "Cloudflare Edge · Zero-RCE Silent Telemetry",
  },
  "auth-pwd-label": {
    zh: "管理员访问口令",
    en: "Admin Access Password",
  },
  "auth-submit": {
    zh: "解锁监控看板",
    en: "Unlock Dashboard",
  },
  "btn-passkey-login": {
    zh: "🔑 使用 Passkey 免密解锁",
    en: "🔑 Unlock with Passkey",
  },
  "auth-foot-1": {
    zh: "未鉴权请求零 D1 读取消耗",
    en: "Zero D1 Reads Before Auth",
  },
  "auth-foot-2": {
    zh: "60s 短连接上报",
    en: "60s Stateless Short-Conn",
  },
  "brand-pill-text": {
    zh: "60s 短连接 · 零远控",
    en: "60s Short-Conn · Zero-RCE",
  },
  "brand-sub-text": {
    zh: "Cloudflare Workers + D1 边缘私有监控",
    en: "Private Edge Telemetry on Cloudflare Workers + D1",
  },
  "tab-label-overview": { zh: "总览看板", en: "Overview" },
  "tab-label-events": { zh: "事件与告警流", en: "Events & Alerts" },
  "tab-label-manage": { zh: "节点接入与告警配置", en: "Nodes & Alerts" },
  "theme-btn-system": { zh: "自动", en: "Auto" },
  "theme-btn-light": { zh: "浅色", en: "Light" },
  "theme-btn-dark": { zh: "深色", en: "Dark" },
  "dev-warn-text": {
    zh: "本地调试模式：当前使用默认口令，部署上线前请执行 <code>wrangler secret put ADMIN_PASSWORD</code> 设置专属强口令。",
    en: "Local Dev Mode: using default password. Run <code>wrangler secret put ADMIN_PASSWORD</code> before deploying to production.",
  },
  "filter-lbl-all": { zh: "全部节点", en: "All" },
  "filter-lbl-overseas": { zh: "海外节点", en: "Overseas" },
  "filter-lbl-domestic": { zh: "国内节点", en: "Domestic" },
  "filter-lbl-attention": { zh: "异常 / 预警", en: "Attention" },
  "mode-lbl-cards": { zh: "仪表卡片", en: "Cards" },
  "mode-lbl-table": { zh: "紧凑对比表", en: "Table" },
  "btn-quick-enroll": { zh: "⚡ 单次自动接入", en: "⚡ Auto-Enroll" },
  "btn-quick-add": { zh: "+ 新增服务器", en: "+ Add Server" },
  "empty-title": { zh: "尚未添加监控节点", en: "No Servers Added Yet" },
  "empty-desc": {
    zh: "点击右上角「+ 新增服务器」为你的 Linux / OpenWrt / FreeBSD 主机创建独立上报 Token 与只读沙箱安装命令。",
    en: "Click '+ Add Server' or 'Auto-Enroll' above to issue an isolated token and read-only installer command.",
  },
  "btn-empty-add": { zh: "+ 添加第一台服务器", en: "+ Add First Server" },
  "search-empty-desc": {
    zh: "支持按节点名称、ID、地区标签或备注关键词搜索。",
    en: "Search by server name, ID, region label, OS, or notes.",
  },
  "btn-reset-filters": { zh: "清空搜索与筛选", en: "Reset Filters" },
  "th-srv-region": { zh: "服务器 / 区域", en: "Server / Region" },
  "th-srv-status": { zh: "状态 / 心跳", en: "Status / Heartbeat" },
  "th-srv-mem": { zh: "内存", en: "Memory" },
  "th-srv-disk": { zh: "磁盘", en: "Disk" },
  "th-srv-rate": { zh: "近1m均速", en: "1m Avg Rate" },
  "th-srv-quota": { zh: "月度计费流量进度", en: "Monthly Traffic Quota" },
  "th-srv-expiry": { zh: "续费到期", en: "Expiry" },
  "th-srv-actions": { zh: "操作", en: "Actions" },
  "ev-pill-all": { zh: "全部记录", en: "All Events" },
  "ev-pill-offline": { zh: "离线 / 恢复 / 抖动自愈", en: "Offline / Recovery / Jitter" },
  "ev-pill-traffic": { zh: "月流量预警", en: "Traffic Alerts" },
  "ev-pill-resource": { zh: "持续资源异常", en: "Resource Alerts" },
  "ev-pill-expiry": { zh: "续费到期提醒", en: "Renewal Alerts" },
  "btn-run-cron": { zh: "手动执行一次巡检与小时归档", en: "Run Check & Hourly Rollup" },
  "th-ev-time": { zh: "发生时间 (UTC+8)", en: "Time (UTC+8)" },
  "th-ev-node": { zh: "节点名称", en: "Node" },
  "th-ev-cat": { zh: "事件类别", en: "Category" },
  "th-ev-detail": {
    zh: "事件详情（含补传采样与流量续算）",
    en: "Details (Backfill & Monotonic Accounting)",
  },
  "th-ev-delivery": { zh: "告警投递", en: "Delivery" },
  "subtab-lbl-nodes": { zh: "节点接入与脚本", en: "Nodes & Scripts" },
  "subtab-lbl-notify": { zh: "告警通知通道", en: "Alert Channels" },
  "subtab-lbl-system": { zh: "系统健康与安全", en: "System & Security" },
  "btn-copy-global-upgrade": { zh: "复制通用升级命令", en: "Copy Fleet Upgrade Cmd" },
  "btn-manage-add": { zh: "+ 手动新增节点", en: "+ Add Node" },
  "enroll-card-title": {
    zh: "⚡ 单次自动接入新服务器（用过即作废）",
    en: "⚡ Single-Use Auto-Enroll (Burn After First Use)",
  },
  "enroll-card-desc": {
    zh: "在目标 Linux / OpenWrt / FreeBSD 主机运行一条命令即可自动识别系统/架构/网卡并由 Cloudflare 原生判别国内外与离线阈值",
    en: "Run one POSIX sh command on Linux / OpenWrt / FreeBSD to auto-detect OS/arch/NIC and CF edge region",
  },
  "enroll-preset-lbl": {
    zh: "预设节点名称（可选，留空自动用主机名）",
    en: "Preset Node Name (optional, defaults to hostname)",
  },
  "enroll-ttl-lbl": { zh: "未使用有效期", en: "Unused TTL" },
  "opt-ttl-15": { zh: "15 分钟", en: "15 min" },
  "opt-ttl-30": { zh: "30 分钟（推荐）", en: "30 min (Rec.)" },
  "opt-ttl-60": { zh: "60 分钟", en: "60 min" },
  "btn-create-enroll": { zh: "生成单次接入命令", en: "Generate Auto-Enroll Cmd" },
  "enroll-box-title": {
    zh: "单次自动接入命令（仅限 1 台服务器 · 用过立即作废）",
    en: "One-Time Enrollment Command (1 Host · Burned Immediately on Use)",
  },
  "btn-revoke-fresh-enroll": { zh: "立即作废", en: "Revoke" },
  "btn-copy-enroll": { zh: "复制命令", en: "Copy Command" },
  "enroll-pending-title": { zh: "待核销的单次接入码", en: "Pending Unused Enrollment Keys" },
  "fleet-list-title": {
    zh: "已有节点管理（点击任意节点弹窗查看部署 / 升级脚本）",
    en: "Managed Fleet (Click to View Install / Upgrade Script)",
  },
  "fleet-list-desc": {
    zh: "每台主机独立 Token · 纯出站 60s 短连接 · 零入站端口 · systemd / OpenRC / procd / rc.d 沙箱",
    en: "Isolated per-node token · 60s outbound short-conn · Zero inbound ports · systemd / OpenRC / procd / rc.d",
  },
  "notify-form-title": {
    zh: "告警通知通道（Notifier）",
    en: "Alert Notification Channels",
  },
  "notify-form-desc": {
    zh: "支持邮件与企微 / TG / Bark / 飞书 / 钉钉 / Discord / Ntfy 并行推送；面板 AES-256-GCM 加密直配与 CF Secret 双轨兼容",
    en: "Parallel Email + WeCom / TG / Bark / Feishu / DingTalk / Discord / Ntfy with AES-256-GCM encrypted vault",
  },
  "lbl-notify-master": {
    zh: "启用全局告警推送（离线 / 恢复 / 流量 80%&95% / OOM / 资源 / 到期）",
    en: "Enable Global Alert Delivery (Offline / Recovery / Quota 80%&95% / OOM / Resource / Expiry)",
  },
  "lbl-alert-locale": {
    zh: "外发告警通知语言 (Alert Push Language)",
    en: "Outbound Alert Push Language",
  },
  "opt-locale-zh": { zh: "简体中文 (默认)", en: "Simplified Chinese (Default)" },
  "legend-email": { zh: "邮件通道（可选）", en: "Email Channel (Optional)" },
  "lbl-email-driver": { zh: "主邮件发送驱动", en: "Primary Email Provider" },
  "opt-prov-cf": {
    zh: "Cloudflare Email Sending (原生 send_email 绑定，零第三方依赖)",
    en: "Cloudflare Email Sending (native send_email, zero third-party deps)",
  },
  "opt-prov-resend": {
    zh: "Resend HTTP API (不改动主域名已有 MX 记录)",
    en: "Resend HTTP API (keeps existing MX records untouched)",
  },
  "opt-prov-brevo": {
    zh: "Brevo HTTP API (不改动主域名已有 MX 记录)",
    en: "Brevo HTTP API (keeps existing MX records untouched)",
  },
  "opt-prov-none": {
    zh: "不启用邮件（仅用下方即时通讯 / App 推送通道）",
    en: "Disable Email (use IM / Push channels below only)",
  },
  "opt-prov-console": {
    zh: "仅记录事件日志 (本地调试 / 暂不外发)",
    en: "Console Log Only (local dev / no external email)",
  },
  "lbl-email-from": { zh: "发件人地址 (From)", en: "Sender Email (From)" },
  "lbl-email-to": { zh: "接收告警邮箱 (To)", en: "Recipient Email (To)" },
  "legend-im": {
    zh: "即时通讯通道（可与邮件并行或独立使用）",
    en: "Instant Messaging & Push Channels (Parallel or Standalone)",
  },
  "lbl-ch-wecom": { zh: "企业微信群机器人 Webhook", en: "WeCom Group Robot Webhook" },
  "sum-ch-wecom": {
    zh: "配置 Webhook 地址（面板加密存储 · 兼容 CF Secret）",
    en: "Configure Webhook URL (AES-256-GCM Vault · CF Secret fallback)",
  },
  "lbl-ch-tg": { zh: "Telegram Bot 即时推送", en: "Telegram Bot Instant Push" },
  "sum-ch-tg": {
    zh: "配置 Bot Token / Chat ID（面板加密存储 · 兼容 CF Secret）",
    en: "Configure Bot Token / Chat ID (AES-256-GCM Vault · CF Secret fallback)",
  },
  "lbl-ch-bark": { zh: "Bark iOS 强提醒直推", en: "Bark iOS Direct Push" },
  "sum-ch-bark": {
    zh: "配置 Bark 地址（支持官方 api.day.app 与自建公网 HTTPS）",
    en: "Configure Bark URL (api.day.app or self-hosted public HTTPS)",
  },
  "lbl-ch-feishu": { zh: "飞书 / Lark 群机器人卡片推送", en: "Feishu / Lark Bot Card Push" },
  "sum-ch-feishu": {
    zh: "配置飞书 Webhook 与可选 HMAC-SHA256 签名密钥",
    en: "Configure Feishu / Lark Webhook & optional HMAC-SHA256 secret",
  },
  "lbl-ch-dingtalk": { zh: "钉钉群机器人 Webhook", en: "DingTalk Robot Webhook" },
  "sum-ch-dingtalk": {
    zh: "配置钉钉 Webhook 与可选 SEC 加签密钥",
    en: "Configure DingTalk Webhook & optional SEC signing secret",
  },
  "lbl-ch-discord": { zh: "Discord 频道 Webhook (Embed 卡片)", en: "Discord Channel Webhook (Embed)" },
  "sum-ch-discord": {
    zh: "配置官方 Discord Webhook 地址",
    en: "Configure official Discord Webhook URL",
  },
  "lbl-ch-ntfy": { zh: "Ntfy 轻量推送（支持 ntfy.sh 与自建实例）", en: "Ntfy Push (ntfy.sh or self-hosted)" },
  "sum-ch-ntfy": {
    zh: "配置加密主题地址与可选 Bearer Token",
    en: "Configure encrypted topic URL & optional Bearer token",
  },
  "legend-weekly": {
    zh: "每周健康与续费摘要周报（存活巡检定心丸）",
    en: "Weekly Health & Renewal Digest",
  },
  "lbl-weekly-digest-main": {
    zh: "每周一 09:00 (UTC+8) 自动推送「近 7 日真实采样可用率 + 流量池汇总 + 30 天内待续费清单」（复用每日 Cron 游标，零额外定时开销）",
    en: "Auto-send every Mon 09:00 (UTC+8): 7d sample availability, traffic pool summary & 30d upcoming renewals",
  },
  "legend-resource": {
    zh: "持续资源异常告警（防挖矿 / 爆盘 / Swap 压力）",
    en: "Sustained Resource Anomaly Alerts (Anti-Miner / Disk / Swap)",
  },
  "lbl-res-enable": {
    zh: "启用持续资源异常告警（仅触发与恢复各推一次 · 正常心跳零额外 D1 读）",
    en: "Enable sustained resource alerts (edge-triggered once on alert/recovery · zero extra D1 reads)",
  },
  "lbl-res-cpu-pct": { zh: "CPU 持续阈值 (%)", en: "Sustained CPU Threshold (%)" },
  "lbl-res-cpu-min": { zh: "CPU 持续时长 (分钟)", en: "CPU Sustain Duration (min)" },
  "lbl-res-disk-pct": { zh: "磁盘空间告警阈值 (%)", en: "Disk Usage Threshold (%)" },
  "lbl-res-swap-pct": {
    zh: "Swap 压力阈值 (%, 需同步内存≥80%)",
    en: "Swap Pressure Threshold (%, with RAM ≥80%)",
  },
  "hint-res-alerts": {
    zh: "CPU 告警需连续多分钟超阈值才触发，屏蔽瞬时编译/备份尖峰；Swap 告警配合内存 ≥ 80% 过滤，屏蔽闲置冷 Swap 误报。",
    en: "CPU alerts require sustained high load to ignore brief compile/backup spikes; Swap alerts require RAM ≥80% to avoid cold-swap noise.",
  },
  "legend-custom-origin": {
    zh: "Agent 独立上报域名（可选 · 面板与上报解耦）",
    en: "Dedicated Agent Report Origin (Optional)",
  },
  "lbl-custom-origin": {
    zh: "自定义 Agent 上报基址 (HTTPS Origin)",
    en: "Custom Agent Report Base Origin (HTTPS)",
  },
  "custom-report-origin-hint": {
    zh: "留空默认使用当前面板域名。可填写绑定在同一 Worker 的备用公网 HTTPS 域名（如 <code>https://report.example.com</code>），安装/升级脚本将自动指向该域名，便于面板侧独立开启严格 CF Access 鉴权。",
    en: "Leave empty to use the dashboard domain. Optionally set a second public HTTPS origin bound to the same Worker (e.g. <code>https://report.example.com</code>) to decouple Agent reporting from strict CF Access.",
  },
  "btn-save-notify": { zh: "保存通知设置", en: "Save Settings" },
  "btn-test-notify": { zh: "发送测试通知", en: "Send Test Alert" },
  "btn-send-digest": { zh: "立即推送一份周报", en: "Send Weekly Digest Now" },
  "lbl-weekly-digest-updates": {
    zh: "周报顺带检测 GitHub 上游最新稳定版（默认关闭 · 仅随周报由 CF 边缘匿名查询，发现新稳定版才附带提醒）",
    en: "Check upstream GitHub stable release in weekly digest (opt-in · anonymous edge query, alerts only on new release)",
  },
  "cron-card-title": { zh: "边缘 Cron 巡检与归档健康度", en: "Edge Cron & Rollup Health" },
  "dt-cron-hourly": { zh: "最近整点归档", en: "Last Hourly Rollup" },
  "dt-cron-daily": { zh: "最近每日维护", en: "Last Daily Maint" },
  "dt-cron-weekly": { zh: "最近健康周报", en: "Last Weekly Digest" },
  "dt-sys-worker": { zh: "Worker 版本", en: "Worker Version" },
  "dt-sys-fleet": { zh: "Agent 集群版本", en: "Agent Fleet" },
  "dt-sys-project": { zh: "开源项目", en: "Open Source" },
  "link-proj-github": { zh: "GitHub 仓库", en: "GitHub" },
  "link-proj-releases": { zh: "更新日志", en: "Releases" },
  "link-proj-docs": { zh: "运维文档", en: "Docs" },
  "btn-run-cron-manage": {
    zh: "立即执行一次巡检与小时归档",
    en: "Run Check & Hourly Rollup Now",
  },
  "btn-check-update": { zh: "检查新版本", en: "Check Updates" },
  "cheatsheet-title": { zh: "通用 Agent 运维命令速查", en: "Fleet Agent CLI Cheatsheet" },
  "cheatsheet-upg-lbl": {
    zh: "无感原地升级（保留现有 Token 与优选 IP）",
    en: "In-place binary upgrade (preserves token & agent.env)",
  },
  "btn-sys-copy-upgrade": { zh: "复制", en: "Copy" },
  "cheatsheet-uninst-lbl": {
    zh: "彻底卸载 Agent 与沙箱配置",
    en: "Cleanly uninstall Agent & service config",
  },
  "btn-sys-copy-uninstall": { zh: "复制", en: "Copy" },
  "passkey-card-title": {
    zh: "WebAuthn / Passkey 硬件免密解锁（零第三方依赖）",
    en: "WebAuthn / Passkey Passwordless Unlock (Zero Dependencies)",
  },
  "passkey-card-desc": {
    zh: "使用 Cloudflare 原生 Web Crypto (ES256 P-256 / Ed25519) 校验指纹、Face ID、Windows Hello 或 YubiKey，免输口令秒开面板。",
    en: "Verify Touch ID, Face ID, Windows Hello, or YubiKey natively at the edge via Web Crypto (ES256 / Ed25519).",
  },
  "btn-register-passkey": {
    zh: "+ 绑定当前设备 Passkey",
    en: "+ Register Passkey",
  },
  "backup-card-title": {
    zh: "配置备份与恢复（安全脱敏 JSON）",
    en: "Sanitized Config Backup & Restore (JSON)",
  },
  "backup-card-desc": {
    zh: "用于跨账号迁移或批量配置归档。导出的 JSON 严格剔除节点 Token 哈希及所有 IM / Webhook（企微、Telegram、Bark、飞书、钉钉、Discord、Ntfy）加密密文，可安全存盘；导入时按节点 ID 原地更新非涉密参数并自动保留现有 Token、历史流量与通知密文。",
    en: "Safe cross-account migration & config archive. Exports strip all node token hashes and all encrypted IM/Webhook vault secrets; imports update metadata in-place while preserving existing tokens, traffic counters, and vault credentials.",
  },
  "btn-export-backup": { zh: "导出脱敏配置 JSON", en: "Export Sanitized JSON" },
  "btn-import-backup": { zh: "导入并恢复配置", en: "Import & Restore JSON" },
  "sec-card-title": {
    zh: "Cloudflare Access、防刷与凭证加密说明",
    en: "Cloudflare Access, Anti-Abuse & Vault Encryption",
  },
  "sec-li-1": {
    zh: "若整站叠加 Cloudflare Access (Zero Trust)，可将 <code>/api/v1/report</code>、<code>/api/v1/enroll</code>、<code>/install-agent.sh</code> 与 <code>/releases/*</code> 设为 <strong>Bypass</strong>，或安装时传入 <code>--cf-access-id</code> / <code>--cf-access-secret</code> 使用 Service Token 鉴权，亦可在「告警通知通道」配置独立上报域名实现面板与上报分离。",
    en: "When protecting this domain with Cloudflare Access, set <code>/api/v1/report</code>, <code>/api/v1/enroll</code>, <code>/install-agent.sh</code>, and <code>/releases/*</code> to <strong>Bypass</strong>, pass <code>--cf-access-id</code> / <code>--cf-access-secret</code>, or configure a dedicated report origin.",
  },
  "sec-li-2": {
    zh: "面板内置签名 Cookie 与原生 WebAuthn Passkey 鉴权、同源 CSRF 防护、请求体上限防护与内存态登录/挑战限流：未登录请求在接触 D1 前直接返回 <code>401</code>，爬虫无法消耗 D1 500 万行/天读额度。",
    en: "Signed HttpOnly cookies, native WebAuthn Passkey verification, strict same-origin CSRF checks, bounded JSON parsing, and isolate-memory rate limits reject unauthenticated requests with <code>401</code> before touching D1.",
  },
  "sec-li-3": {
    zh: "全部 7 路 IM / Webhook 通道凭证（企微、Telegram、Bark、飞书、钉钉、Discord、Ntfy）在面板中均采用 <strong>AES-256-GCM 加密存库 + 只写不回显</strong>，密钥优先由 <code>SESSION_SECRET</code> 派生，兼容 Cloudflare Dashboard Secret。",
    en: "All 7 IM / Webhook channel credentials (WeCom, Telegram, Bark, Feishu, DingTalk, Discord, Ntfy) are encrypted at rest with <strong>AES-256-GCM (write-only, never echoed)</strong> using keys derived from <code>SESSION_SECRET</code>, with seamless fallback to Cloudflare Secrets.",
  },
  "btn-detail-edit": { zh: "配置", en: "Edit" },
  "btn-detail-close": { zh: "关闭 (Esc)", en: "Close (Esc)" },
  "range-24h": { zh: "24 小时", en: "24 Hours" },
  "range-7d": { zh: "7 天明细", en: "7 Days" },
  "range-30d": { zh: "30 天月线", en: "30 Days" },
  "range-90d": { zh: "90 天季线", en: "90 Days" },
  "chart-cpu-title": { zh: "CPU 与内存占用率趋势", en: "CPU & Memory Utilization" },
  "chart-net-title": { zh: "分时段网络流量消耗", en: "Interval Network Traffic" },
  "btn-editor-cancel": { zh: "取消", en: "Cancel" },
  "btn-editor-submit": { zh: "保存节点配置", en: "Save Server" },
  "btn-delete-node": { zh: "删除节点", en: "Delete Server" },
  "btn-script-edit": { zh: "编辑参数", en: "Edit Config" },
  "btn-script-close": { zh: "关闭 (Esc)", en: "Close (Esc)" },
  "btn-rotate-token": { zh: "轮换独立 Token", en: "Rotate Token" },
  "fx-dialog-title": { zh: "FinOps 离线参考汇率微调", en: "FinOps Offline FX Reference Rates" },
  "fx-dialog-sub": {
    zh: "不连接任何外部汇率 API，折算汇率仅保存在当前浏览器本地",
    en: "Zero external FX API calls; custom rates are stored locally in your browser",
  },
  "btn-fx-reset": { zh: "恢复默认汇率", en: "Reset Defaults" },
  "btn-fx-save": { zh: "保存本地汇率", en: "Save Rates" },
};

const PLACEHOLDER_MAP: Record<string, DomTextEntry> = {
  "auth-password": { zh: "输入面板访问口令...", en: "Enter admin password..." },
  "node-search": { zh: "搜索节点名 / 地区 / 备注...", en: "Search node / region..." },
  "manage-node-search": {
    zh: "搜索节点名 / ID / 地区 / 版本...",
    en: "Search node / ID / version...",
  },
  "enroll-preset-name": {
    zh: "例如：Oracle-Seoul-ARM / OpenWrt-Home",
    en: "e.g. Oracle-Seoul-ARM / OpenWrt-Home",
  },
  "passkey-label-input": {
    zh: "设备备注（如 MacBook Touch ID / iPhone）",
    en: "Device label (e.g. MacBook Touch ID / YubiKey)",
  },
};

export function applyStaticDomTranslations(loc: UiLocale = activeLocale): void {
  document.documentElement.lang = loc === "en" ? "en" : "zh-CN";
  document.title =
    loc === "en"
      ? "QuietPulse — Zero-RCE Edge Server Telemetry"
      : "QuietPulse — 边缘静默探针";

  for (const [id, pair] of Object.entries(STATIC_ID_HTML)) {
    const el = document.getElementById(id);
    if (!el) continue;
    const val = loc === "en" ? pair.en : pair.zh;
    if (val.includes("<code>") || val.includes("<strong>")) {
      el.innerHTML = val;
    } else {
      el.textContent = val;
    }
  }

  for (const [id, pair] of Object.entries(PLACEHOLDER_MAP)) {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el) {
      el.placeholder = loc === "en" ? pair.en : pair.zh;
    }
  }

  const langBtn = document.getElementById("btn-lang-toggle");
  if (langBtn) {
    langBtn.textContent = loc === "en" ? "中文" : "EN";
    langBtn.title = loc === "en" ? "切换为简体中文界面" : "Switch UI to English";
    langBtn.setAttribute(
      "aria-label",
      loc === "en" ? "切换为简体中文界面" : "Switch UI to English"
    );
  }
  const authLangBtn = document.getElementById("btn-auth-lang");
  if (authLangBtn) {
    authLangBtn.textContent = loc === "en" ? "中文" : "EN";
    authLangBtn.title = loc === "en" ? "切换为简体中文界面" : "Switch UI to English";
  }
  const logoutBtn = document.getElementById("btn-logout");
  if (logoutBtn) {
    logoutBtn.title = loc === "en" ? "Lock & sign out" : "锁定并退出登录";
    logoutBtn.setAttribute("aria-label", loc === "en" ? "Sign out" : "退出登录");
  }
  const refreshBtn = document.getElementById("btn-refresh");
  if (refreshBtn) {
    refreshBtn.title = loc === "en" ? "Refresh now" : "立即手动刷新一次";
  }
  const dismissDevBtn = document.getElementById("btn-dismiss-dev-warn");
  if (dismissDevBtn) {
    dismissDevBtn.setAttribute("aria-label", loc === "en" ? "Dismiss notice" : "关闭提示");
  }
}
