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

/**
 * Copy guideline (v2): labels are short nouns/verbs; explanations go into hint text
 * or tooltips; architecture/security selling points live in the docs site.
 */
const STATIC_ID_HTML: Record<string, DomTextEntry> = {
  "auth-subtitle": { zh: "私有服务器监控", en: "Private server monitoring" },
  "auth-pwd-label": { zh: "访问口令", en: "Password" },
  "auth-submit": { zh: "解锁", en: "Unlock" },
  "btn-passkey-login": { zh: "使用 Passkey 解锁", en: "Unlock with Passkey" },
  "auth-foot-1": { zh: "运行于 Cloudflare Workers", en: "Runs on Cloudflare Workers" },
  "auth-foot-2": { zh: "开源 · MIT", en: "Open source · MIT" },
  "tab-label-overview": { zh: "总览", en: "Overview" },
  "tab-label-events": { zh: "事件", en: "Events" },
  "tab-label-manage": { zh: "设置", en: "Settings" },
  "dev-warn-text": {
    zh: "正在使用默认口令。上线前请执行 <code>wrangler secret put ADMIN_PASSWORD</code>。",
    en: "Using the default password. Run <code>wrangler secret put ADMIN_PASSWORD</code> before going live.",
  },
  "filter-lbl-all": { zh: "全部", en: "All" },
  "filter-lbl-overseas": { zh: "海外", en: "Overseas" },
  "filter-lbl-domestic": { zh: "国内", en: "China" },
  "filter-lbl-attention": { zh: "需关注", en: "Attention" },
  "mode-lbl-cards": { zh: "卡片", en: "Cards" },
  "mode-lbl-table": { zh: "表格", en: "Table" },
  "btn-add-menu-lbl": { zh: "添加节点", en: "Add Node" },
  "empty-title": { zh: "还没有节点", en: "No nodes yet" },
  "empty-desc": {
    zh: "添加第一台服务器，几分钟即可开始监控 Linux / OpenWrt / FreeBSD 主机。",
    en: "Add your first server to start monitoring Linux / OpenWrt / FreeBSD hosts in minutes.",
  },
  "btn-empty-add": { zh: "+ 添加第一个节点", en: "+ Add First Node" },
  "search-empty-desc": {
    zh: "可按名称、ID、地区或备注搜索。",
    en: "Search by name, ID, location or notes.",
  },
  "btn-reset-filters": { zh: "清空筛选", en: "Clear Filters" },
  "th-srv-region": { zh: "节点", en: "Node" },
  "th-srv-status": { zh: "状态", en: "Status" },
  "th-srv-mem": { zh: "内存", en: "Memory" },
  "th-srv-disk": { zh: "磁盘", en: "Disk" },
  "th-srv-rate": { zh: "实时速率", en: "Live Rate" },
  "th-srv-quota": { zh: "本月流量", en: "Monthly Traffic" },
  "th-srv-expiry": { zh: "到期", en: "Expiry" },
  "th-srv-actions": { zh: "操作", en: "Actions" },
  "ev-pill-all": { zh: "全部", en: "All" },
  "ev-pill-offline": { zh: "在线状态", en: "Availability" },
  "ev-pill-traffic": { zh: "流量", en: "Traffic" },
  "ev-pill-resource": { zh: "资源", en: "Resources" },
  "ev-pill-expiry": { zh: "续费", en: "Renewal" },
  "ev-pill-system": { zh: "系统", en: "System" },
  "btn-export-events-csv": { zh: "导出 CSV", en: "Export CSV" },
  "btn-run-cron": { zh: "立即巡检", en: "Run Check" },
  "th-ev-time": { zh: "时间", en: "Time" },
  "th-ev-node": { zh: "节点", en: "Node" },
  "th-ev-cat": { zh: "类型", en: "Type" },
  "th-ev-detail": { zh: "详情", en: "Details" },
  "th-ev-delivery": { zh: "推送", en: "Delivery" },
  "subtab-lbl-nodes": { zh: "节点", en: "Nodes" },
  "subtab-lbl-notify": { zh: "通知", en: "Notifications" },
  "subtab-lbl-system": { zh: "系统", en: "System" },
  "btn-copy-global-upgrade": { zh: "复制升级命令", en: "Copy Upgrade Command" },
  "btn-manage-add": { zh: "+ 手动添加", en: "+ Add Manually" },
  "enroll-card-title": { zh: "一键接入新节点", en: "Quick Enroll" },
  "enroll-card-desc": {
    zh: "在目标主机执行一条命令，自动识别系统与网卡并完成注册。命令仅可使用一次。",
    en: "Run one command on the host to auto-detect and register it. The command works once.",
  },
  "enroll-preset-lbl": { zh: "节点名称（可选）", en: "Node name (optional)" },
  "enroll-tags-lbl": { zh: "预设标签（可选）", en: "Preset tags (optional)" },
  "enroll-ttl-lbl": { zh: "有效期", en: "Expires in" },
  "opt-ttl-15": { zh: "15 分钟", en: "15 min" },
  "opt-ttl-30": { zh: "30 分钟", en: "30 min" },
  "opt-ttl-60": { zh: "60 分钟", en: "60 min" },
  "btn-create-enroll": { zh: "生成接入命令", en: "Generate Command" },
  "enroll-box-title": { zh: "接入命令（仅限 1 台 · 用后作废）", en: "Enroll command (1 host · single use)" },
  "btn-revoke-fresh-enroll": { zh: "作废", en: "Revoke" },
  "btn-copy-enroll": { zh: "复制命令", en: "Copy Command" },
  "enroll-pending-title": { zh: "未使用的接入码", en: "Unused enroll keys" },
  "fleet-list-title": { zh: "节点列表", en: "Nodes" },
  "fleet-list-desc": {
    zh: "点击节点查看安装 / 升级命令",
    en: "Click a node to view its install / upgrade command",
  },
  "notify-form-title": { zh: "通知渠道", en: "Notification Channels" },
  "notify-form-desc": {
    zh: "可同时启用多个渠道。",
    en: "Enable as many channels as you like.",
  },
  "lbl-notify-master": { zh: "启用告警推送", en: "Enable alert delivery" },
  "lbl-alert-locale": { zh: "推送语言", en: "Message language" },
  "opt-locale-zh": { zh: "简体中文", en: "Simplified Chinese" },
  "opt-locale-en": { zh: "English", en: "English" },
  "legend-email": { zh: "邮件", en: "Email" },
  "lbl-email-driver": { zh: "发送方式", en: "Provider" },
  "opt-prov-cf": { zh: "Cloudflare Email（推荐）", en: "Cloudflare Email (recommended)" },
  "opt-prov-smtp": { zh: "通用 SMTP 直连（QQ / 163 / Gmail 等）", en: "Direct SMTP (QQ / 163 / Gmail / Custom)" },
  "opt-prov-resend": { zh: "Resend", en: "Resend" },
  "opt-prov-brevo": { zh: "Brevo", en: "Brevo" },
  "opt-prov-none": { zh: "不使用邮件", en: "No email" },
  "opt-prov-console": { zh: "仅记录日志（调试）", en: "Log only (debug)" },
  "lbl-email-from": { zh: "发件地址", en: "From" },
  "lbl-email-to": { zh: "收件地址", en: "To" },
  "legend-im": { zh: "即时通讯与推送", en: "Chat & Push" },
  "lbl-ch-wecom": { zh: "企业微信", en: "WeCom" },
  "sum-ch-wecom": { zh: "配置 Webhook", en: "Configure webhook" },
  "lbl-ch-tg": { zh: "Telegram", en: "Telegram" },
  "sum-ch-tg": { zh: "配置 Bot Token 与 Chat ID", en: "Configure bot token & chat ID" },
  "lbl-ch-bark": { zh: "Bark (iOS)", en: "Bark (iOS)" },
  "sum-ch-bark": { zh: "配置推送地址", en: "Configure push URL" },
  "lbl-ch-feishu": { zh: "飞书 / Lark", en: "Feishu / Lark" },
  "sum-ch-feishu": { zh: "配置 Webhook 与签名密钥", en: "Configure webhook & signing secret" },
  "lbl-ch-dingtalk": { zh: "钉钉", en: "DingTalk" },
  "sum-ch-dingtalk": { zh: "配置 Webhook 与加签密钥", en: "Configure webhook & signing secret" },
  "lbl-ch-discord": { zh: "Discord", en: "Discord" },
  "sum-ch-discord": { zh: "配置 Webhook", en: "Configure webhook" },
  "lbl-ch-ntfy": { zh: "Ntfy", en: "Ntfy" },
  "sum-ch-ntfy": { zh: "配置主题地址与令牌", en: "Configure topic URL & token" },
  "lbl-ch-webhook": { zh: "自定义模板 Webhook", en: "Custom Template Webhook" },
  "sum-ch-webhook": { zh: "配置地址、JSON/表单模板与请求头", en: "Configure URL, template & optional header" },
  "legend-weekly": { zh: "每周摘要", en: "Weekly Digest" },
  "lbl-weekly-digest-main": {
    zh: "每周一 09:00 推送可用率、流量与待续费摘要",
    en: "Send availability, traffic and renewal summary every Monday 09:00",
  },
  "lbl-weekly-digest-updates": { zh: "同时检查新版本", en: "Also check for new releases" },
  "legend-resource": { zh: "资源告警", en: "Resource Alerts" },
  "lbl-res-enable": { zh: "启用持续资源告警", en: "Enable sustained resource alerts" },
  "lbl-res-cpu-pct": { zh: "CPU 阈值 (%)", en: "CPU threshold (%)" },
  "lbl-res-cpu-min": { zh: "持续时长 (分钟)", en: "Duration (min)" },
  "lbl-res-disk-pct": { zh: "磁盘阈值 (%)", en: "Disk threshold (%)" },
  "lbl-res-inode-pct": { zh: "Inode 阈值 (%)", en: "Inode threshold (%)" },
  "lbl-res-swap-pct": { zh: "Swap 阈值 (%)", en: "Swap threshold (%)" },
  "lbl-res-tcp-inuse": { zh: "TCP 活跃连接阈值（0 关闭）", en: "TCP active threshold (0 = off)" },
  "lbl-res-tcp-tw": { zh: "TCP TIME_WAIT 阈值（0 关闭）", en: "TCP TIME_WAIT threshold (0 = off)" },
  "hint-res-alerts": {
    zh: "CPU 需持续超阈值才告警；Swap 告警仅在内存 ≥ 80% 时触发；TCP 阈值填 0 关闭，连续 3 次超阈值触发、回落至 80% 以下恢复。",
    en: "CPU must stay above threshold; Swap fires only when RAM ≥ 80%; TCP alerts (0 = off) trigger after 3 consecutive ticks and recover below 80%.",
  },
  "legend-quiet-hours": { zh: "夜间免打扰 (Quiet Hours)", en: "Quiet Hours" },
  "lbl-quiet-enable": {
    zh: "启用免打扰静默窗口（仍记录事件日志，不外发普通/警告通知）",
    en: "Enable quiet hours (still logs events, silences routine/warning notifications)",
  },
  "lbl-quiet-start": { zh: "开始时间", en: "Start" },
  "lbl-quiet-end": { zh: "结束时间", en: "End" },
  "lbl-quiet-tz": { zh: "时区", en: "Timezone" },
  "lbl-quiet-allow-critical": {
    zh: "允许严重告警穿透免打扰（离线 / OOM / 只读文件系统 / 95% 流量）",
    en: "Allow critical alerts through (offline / OOM / read-only FS / 95% traffic)",
  },
  "hint-quiet-hours": {
    zh: "支持跨午夜窗口（如 23:00 → 07:00）。手动测试与周报不受免打扰影响。",
    en: "Supports overnight ranges (e.g. 23:00 → 07:00). Manual test and digest bypass Quiet Hours.",
  },
  "legend-custom-origin": { zh: "高级：独立上报域名", en: "Advanced: Report Origin" },
  "lbl-custom-origin": { zh: "上报域名（可选）", en: "Report origin (optional)" },
  "custom-report-origin-hint": {
    zh: "留空则使用当前面板域名。可用于将 Agent 上报与面板访问分离（如面板单独开启 Cloudflare Access）。",
    en: "Leave empty to use this dashboard's domain. Use it to separate agent reporting from dashboard access (e.g. Cloudflare Access on the dashboard only).",
  },
  "btn-save-notify": { zh: "保存", en: "Save" },
  "btn-test-notify": { zh: "发送测试", en: "Send Test" },
  "btn-send-digest": { zh: "立即发送周报", en: "Send Digest Now" },
  "cron-card-title": { zh: "运行状态", en: "Health" },
  "dt-cron-hourly": { zh: "整点归档", en: "Hourly rollup" },
  "dt-cron-daily": { zh: "每日维护", en: "Daily maintenance" },
  "dt-cron-weekly": { zh: "周报", en: "Weekly digest" },
  "dt-sys-worker": { zh: "面板版本", en: "Worker" },
  "dt-sys-fleet": { zh: "Agent 版本", en: "Agents" },
  "dt-sys-project": { zh: "项目", en: "Project" },
  "link-proj-github": { zh: "GitHub", en: "GitHub" },
  "link-proj-releases": { zh: "更新日志", en: "Releases" },
  "link-proj-docs": { zh: "文档", en: "Docs" },
  "btn-run-cron-manage": { zh: "立即巡检", en: "Run Check Now" },
  "btn-check-update": { zh: "检查更新", en: "Check Updates" },
  "cheatsheet-title": { zh: "常用命令", en: "Commands" },
  "cheatsheet-upg-lbl": { zh: "升级（保留 Token 与配置）", en: "Upgrade (keeps token & config)" },
  "btn-sys-copy-upgrade": { zh: "复制", en: "Copy" },
  "cheatsheet-batch-upg-lbl": { zh: "批量滚动升级（本机 SSH，零远控）", en: "Batch rolling upgrade (local SSH, zero-RCE)" },
  "btn-sys-copy-batch-upgrade": { zh: "复制", en: "Copy" },
  "cheatsheet-uninst-lbl": { zh: "卸载", en: "Uninstall" },
  "btn-sys-copy-uninstall": { zh: "复制", en: "Copy" },
  "passkey-card-title": { zh: "Passkey 免密登录", en: "Passkey Sign-in" },
  "passkey-card-desc": {
    zh: "使用指纹、Face ID、Windows Hello 或安全密钥登录。",
    en: "Sign in with Touch ID, Face ID, Windows Hello or a security key.",
  },
  "passkey-label-lbl": { zh: "设备名称", en: "Device Name" },
  "passkey-pwd-lbl": {
    zh: "当前管理员口令（绑定 / 移除时验证）",
    en: "Current Admin Password (required to add / remove)",
  },
  "btn-register-passkey": { zh: "+ 绑定此设备", en: "+ Add This Device" },
  "backup-card-title": { zh: "备份与恢复", en: "Backup & Restore" },
  "backup-card-desc": {
    zh: "导出的 JSON 不含 Token 与通知凭证，可安全保存；导入时保留现有 Token、流量与凭证。",
    en: "Exported JSON excludes tokens and channel credentials. Importing keeps existing tokens, traffic and credentials.",
  },
  "btn-export-backup": { zh: "导出配置", en: "Export" },
  "btn-import-backup": { zh: "导入配置", en: "Import" },
  "sec-card-title": { zh: "安全说明", en: "Security Notes" },
  "sec-li-1": {
    zh: "整站启用 Cloudflare Access 时，请将 <code>/api/v1/report</code>、<code>/api/v1/enroll</code>、<code>/install-agent.sh</code>、<code>/releases/*</code> 设为 <strong>Bypass</strong>，或安装时传入 <code>--cf-access-id</code> / <code>--cf-access-secret</code>，也可在「通知」中配置独立上报域名。",
    en: "When protecting this domain with Cloudflare Access, set <code>/api/v1/report</code>, <code>/api/v1/enroll</code>, <code>/install-agent.sh</code> and <code>/releases/*</code> to <strong>Bypass</strong>, pass <code>--cf-access-id</code> / <code>--cf-access-secret</code>, or configure a dedicated report origin.",
  },
  "sec-li-2": {
    zh: "签名 Cookie + Passkey 鉴权、同源 CSRF 防护与登录限流：未登录请求在读取 D1 之前即返回 <code>401</code>。",
    en: "Signed cookies, Passkey verification, same-origin CSRF checks and rate limits reject unauthenticated requests with <code>401</code> before touching D1.",
  },
  "sec-li-3": {
    zh: "全部通知渠道凭证均以 <strong>AES-256-GCM 加密存储、只写不回显</strong>，密钥由 <code>SESSION_SECRET</code> 派生。",
    en: "All channel credentials are <strong>AES-256-GCM encrypted and write-only</strong>, with keys derived from <code>SESSION_SECRET</code>.",
  },
  "btn-detail-edit": { zh: "编辑", en: "Edit" },
  "range-24h": { zh: "24 小时", en: "24h" },
  "range-7d": { zh: "7 天", en: "7d" },
  "range-30d": { zh: "30 天", en: "30d" },
  "range-90d": { zh: "90 天", en: "90d" },
  "chart-cpu-title": { zh: "CPU 与内存", en: "CPU & Memory" },
  "cpu-scale-toggle": { zh: "自适应", en: "Auto scale" },
  "chart-net-title": { zh: "网络流量", en: "Network Traffic" },
  "btn-editor-cancel": { zh: "取消", en: "Cancel" },
  "btn-editor-submit": { zh: "保存", en: "Save" },
  "btn-delete-node": { zh: "删除节点", en: "Delete Node" },
  "btn-script-edit": { zh: "编辑", en: "Edit" },
  "btn-rotate-token": { zh: "轮换 Token", en: "Rotate Token" },
  "fx-dialog-title": { zh: "参考汇率", en: "Reference FX Rates" },
  "fx-dialog-sub": { zh: "仅保存在当前浏览器", en: "Stored only in this browser" },
  "btn-fx-reset": { zh: "恢复默认", en: "Reset" },
  "btn-fx-save": { zh: "保存", en: "Save" },
};

const PLACEHOLDER_MAP: Record<string, DomTextEntry> = {
  "auth-password": { zh: "输入访问口令", en: "Enter password" },
  "node-search": { zh: "搜索节点、地区、备注", en: "Search nodes, locations, notes" },
  "ev-search": { zh: "搜索事件标题或详情", en: "Search title or details" },
  "manage-node-search": { zh: "搜索节点、ID、版本", en: "Search nodes, IDs, versions" },
  "enroll-preset-name": { zh: "留空则使用主机名", en: "Defaults to hostname" },
  "enroll-preset-tags": { zh: "如：prod, 落地, jp", en: "e.g. prod, proxy, jp" },
  "passkey-label-input": { zh: "设备名称，如 MacBook", en: "Device name, e.g. MacBook" },
  "passkey-password-input": {
    zh: "输入当前管理员口令以确认操作",
    en: "Enter current admin password to confirm",
  },
};

/**
 * Generic attribute-driven translations for static markup without IDs:
 *   data-en="..."      -> element innerHTML (original Chinese cached in data-zh)
 *   data-en-ph="..."   -> placeholder (original cached in data-zh-ph)
 *   data-en-title="..."-> title / aria-label (original cached in data-zh-title)
 */
function applyAttributeTranslations(loc: UiLocale): void {
  document.querySelectorAll<HTMLElement>("[data-en]").forEach((el) => {
    if (el.dataset.zh === undefined) el.dataset.zh = el.innerHTML;
    el.innerHTML = loc === "en" ? (el.dataset.en ?? "") : el.dataset.zh;
  });
  document.querySelectorAll<HTMLInputElement>("[data-en-ph]").forEach((el) => {
    if (el.dataset.zhPh === undefined) el.dataset.zhPh = el.placeholder;
    el.placeholder = loc === "en" ? (el.dataset.enPh ?? "") : el.dataset.zhPh;
  });
  document.querySelectorAll<HTMLElement>("[data-en-title]").forEach((el) => {
    if (el.dataset.zhTitle === undefined) el.dataset.zhTitle = el.title;
    const t = loc === "en" ? (el.dataset.enTitle ?? "") : el.dataset.zhTitle;
    el.title = t;
    el.setAttribute("aria-label", t);
  });
  document.querySelectorAll<HTMLElement>("[data-en-aria]").forEach((el) => {
    if (el.dataset.zhAria === undefined) el.dataset.zhAria = el.getAttribute("aria-label") || "";
    el.setAttribute("aria-label", loc === "en" ? (el.dataset.enAria ?? "") : el.dataset.zhAria);
  });
}

export function applyStaticDomTranslations(loc: UiLocale = activeLocale): void {
  document.documentElement.lang = loc === "en" ? "en" : "zh-CN";
  document.title = loc === "en" ? "QuietPulse" : "QuietPulse";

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

  applyAttributeTranslations(loc);

  document.querySelectorAll<HTMLElement>("[data-orig-label]").forEach((el) => {
    delete el.dataset.origLabel;
  });

  const langBtn = document.getElementById("btn-lang-toggle");
  if (langBtn) {
    langBtn.textContent = loc === "en" ? "中" : "EN";
    langBtn.title = loc === "en" ? "切换为中文" : "Switch to English";
    langBtn.setAttribute("aria-label", loc === "en" ? "切换为中文" : "Switch to English");
  }
  const authLangBtn = document.getElementById("btn-auth-lang");
  if (authLangBtn) {
    authLangBtn.textContent = loc === "en" ? "中" : "EN";
    authLangBtn.title = loc === "en" ? "切换为中文" : "Switch to English";
  }
  const logoutBtn = document.getElementById("btn-logout");
  if (logoutBtn) {
    logoutBtn.title = loc === "en" ? "Lock" : "锁定";
    logoutBtn.setAttribute("aria-label", loc === "en" ? "Lock" : "锁定");
  }
  const refreshBtn = document.getElementById("btn-refresh");
  if (refreshBtn) {
    refreshBtn.title = loc === "en" ? "Refresh now" : "立即刷新";
  }
  const copyGlobalUpgBtn = document.getElementById("btn-copy-global-upgrade");
  if (copyGlobalUpgBtn) {
    copyGlobalUpgBtn.title =
      loc === "en"
        ? "One upgrade command shared by all existing nodes; preserves tokens and config"
        : "所有已有节点共用同一条升级命令，保留现有 Token 与配置";
  }
  const dismissDevBtn = document.getElementById("btn-dismiss-dev-warn");
  if (dismissDevBtn) {
    dismissDevBtn.setAttribute("aria-label", loc === "en" ? "Dismiss" : "关闭");
  }
  document.querySelectorAll<HTMLElement>(".qp-dialog-x").forEach((btn) => {
    btn.title = loc === "en" ? "Close (Esc)" : "关闭 (Esc)";
    btn.setAttribute("aria-label", loc === "en" ? "Close" : "关闭");
  });
}
