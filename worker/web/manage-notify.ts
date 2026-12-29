import { esc, fmtTimeCN, fmtTzOffset } from "./format";
import { tr } from "./i18n";
import { renderEnrollSection } from "./manage-nodes";
import { renderProjectLinks, renderSystemCheatsheet } from "./manage-system";
import {
  $,
  appState,
  isDemoMode,
  resetSecretVisibility,
  setWorkerVersion,
  shellHooks,
} from "./state";
import type { CronHealthInfo, ExtraVaultChannelKey, SettingsResponse } from "./types";

const DEFAULT_CUSTOM_WEBHOOK_TEMPLATE = [
  "{",
  '  "title": "{{subject}}",',
  '  "server": "{{server}}",',
  '  "server_id": "{{server_id}}",',
  '  "severity": "{{severity}}",',
  '  "summary": "{{summary}}",',
  '  "content": "{{details_md}}",',
  '  "time": "{{time}}"',
  "}",
].join("\n");

const SMTP_PRESETS: Record<string, { host: string; port: number; security: "tls" | "starttls" }> = {
  qq: { host: "smtp.qq.com", port: 465, security: "tls" },
  "163": { host: "smtp.163.com", port: 465, security: "tls" },
  exmail: { host: "smtp.exmail.qq.com", port: 465, security: "tls" },
  aliyun: { host: "smtp.qiye.aliyun.com", port: 465, security: "tls" },
  gmail: { host: "smtp.gmail.com", port: 465, security: "tls" },
  outlook: { host: "smtp.office365.com", port: 587, security: "starttls" },
  fastmail: { host: "smtp.fastmail.com", port: 465, security: "tls" },
};

const WEBHOOK_PRESETS: Record<
  string,
  { contentType: "application/json" | "application/x-www-form-urlencoded"; template: string }
> = {
  serverchan: {
    contentType: "application/x-www-form-urlencoded",
    template: "title={{subject}}&desp={{summary}}%0A%0A{{details_md}}",
  },
  gotify: {
    contentType: "application/json",
    template: JSON.stringify(
      {
        title: "{{severity_emoji}} {{subject}}",
        message: "{{summary}}\n\n{{details_md}}",
        priority: 5,
      },
      null,
      2
    ),
  },
  wxpusher: {
    contentType: "application/json",
    template: JSON.stringify(
      {
        summary: "{{subject}}",
        content: "### {{subject}}\n\n**{{server}}** (`{{server_id}}`)\n\n{{summary}}\n\n{{details_md}}",
        contentType: 3,
      },
      null,
      2
    ),
  },
  pushplus: {
    contentType: "application/json",
    template: JSON.stringify(
      {
        title: "{{subject}}",
        content: "### {{subject}}\n\n{{summary}}\n\n{{details_md}}",
        template: "markdown",
      },
      null,
      2
    ),
  },
  slack: {
    contentType: "application/json",
    template: JSON.stringify(
      {
        text: "{{severity_emoji}} *{{subject}}*\n> {{summary}}\n{{details_md}}",
      },
      null,
      2
    ),
  },
  generic: {
    contentType: "application/json",
    template: DEFAULT_CUSTOM_WEBHOOK_TEMPLATE,
  },
};

export function setNotifyMsg(
  text: string,
  tone: "ok" | "warn" | "error" | "info" = "ok"
): void {
  const note = $("notify-msg");
  note.classList.remove("is-info", "is-warn", "is-error");
  if (tone !== "ok") note.classList.add(`is-${tone}`);
  note.textContent = text;
  note.hidden = !text;
}

export function renderNotifyBindingWarning(): void {
  const warnEl = $("notify-binding-warn");
  const enabled = ($("cfg-notify-enabled") as HTMLInputElement).checked;
  const provider = ($("cfg-notify-provider") as HTMLSelectElement).value;
  const emailFrom = ($("cfg-notify-from") as HTMLInputElement).value.trim();
  const emailTo = ($("cfg-notify-to") as HTMLInputElement).value.trim();
  const wecomEnabled = ($("cfg-notify-wecom") as HTMLInputElement).checked;
  const telegramEnabled = ($("cfg-notify-telegram") as HTMLInputElement).checked;
  const draftWecomUrl = ($("cfg-wecom-url") as HTMLInputElement).value.trim();
  const draftTgToken = ($("cfg-tg-token") as HTMLInputElement).value.trim();
  const draftTgChatId = ($("cfg-tg-chat-id") as HTMLInputElement).value.trim();
  const draftTgApiBase = ($("cfg-tg-api-base") as HTMLInputElement).value.trim().replace(/\/+$/, "");

  const wecomTag = $("tag-wecom-status");
  const tgTag = $("tag-tg-status");
  const wecomVaultBar = $("wecom-vault-bar");
  const wecomVaultNote = $("wecom-vault-note");
  const tgVaultBar = $("tg-vault-bar");
  const tgVaultNote = $("tg-vault-note");
  const tgChatInput = $("cfg-tg-chat-id") as HTMLInputElement;

  const cachedBindings = appState.cachedBindings;
  if (cachedBindings) {
    const b = cachedBindings;

    // 1. WeCom badge + vault status bar
    wecomTag.classList.remove("qp-tag-ok", "qp-tag-warn");
    if (b.wecom_decrypt_error && !b.has_wecom) {
      wecomTag.textContent = tr("密文失效", "Decrypt err");
      wecomTag.classList.add("qp-tag-warn");
    } else if (b.has_wecom) {
      wecomTag.textContent =
        b.wecom_source === "panel"
          ? tr(`已配置 (${b.wecom_hint || "已存"})`, `Vault (${b.wecom_hint || "saved"})`)
          : "CF Secret";
      wecomTag.classList.add("qp-tag-ok");
    } else {
      wecomTag.textContent = tr("未配置", "Not set");
    }

    const showWecomVault = b.wecom_source === "panel" || Boolean(b.wecom_decrypt_error);
    wecomVaultBar.hidden = !showWecomVault;
    if (showWecomVault) {
      const fallbackNote = b.wecom_has_env ? tr("（清除后回退到 CF Secret）", " (falls back to CF Secret if cleared)") : "";
      wecomVaultNote.textContent = b.wecom_decrypt_error
        ? tr(`面板密文无法解密，请重新保存或清除${fallbackNote}`, `Stored secret cannot be decrypted; re-save or clear${fallbackNote}`)
        : tr(`已加密保存：${b.wecom_hint || "已存"}${fallbackNote}`, `Saved in vault: ${b.wecom_hint || "saved"}${fallbackNote}`);
    }

    // 2. Telegram badge + vault status bar
    tgTag.classList.remove("qp-tag-ok", "qp-tag-warn");
    if (b.tg_token_decrypt_error && !b.has_tg_token) {
      tgTag.textContent = tr("密文失效", "Decrypt err");
      tgTag.classList.add("qp-tag-warn");
    } else if (b.has_telegram) {
      const tokSrc = b.tg_token_source || "env";
      const chatSrc = b.tg_chat_id_source || "env";
      if (tokSrc === "panel" && chatSrc === "panel") {
        tgTag.textContent = tr(`已配置 (${b.tg_token_hint || "已存"})`, `Vault (${b.tg_token_hint || "saved"})`);
      } else if (tokSrc === "env" && chatSrc === "env") {
        tgTag.textContent = "CF Secret";
      } else {
        tgTag.textContent = tr("已配置 + Secret", "Vault + Secret");
      }
      tgTag.classList.add("qp-tag-ok");
    } else if (!b.has_tg_token && !b.has_tg_chat_id) {
      tgTag.textContent = tr("未配置", "Not set");
    } else if (!b.has_tg_token) {
      tgTag.textContent = tr("缺 Token", "No token");
    } else {
      tgTag.textContent = tr("缺 Chat ID", "No chat ID");
    }

    tgChatInput.placeholder =
      b.tg_chat_id_source === "env"
        ? tr("由 Cloudflare Secret 提供（留空沿用）", "Set via CF Secret (leave empty to keep)")
        : "-1001234567890";

    const hasTgPanelVault =
      b.tg_token_source === "panel" ||
      b.tg_chat_id_source === "panel" ||
      b.tg_api_base_source === "panel" ||
      Boolean(b.tg_token_decrypt_error);
    tgVaultBar.hidden = !hasTgPanelVault;
    if (hasTgPanelVault) {
      const parts: string[] = [];
      if (b.tg_token_decrypt_error) parts.push(tr("Token 密文失效", "Token decrypt error"));
      else if (b.tg_token_source === "panel") parts.push(`Token ${b.tg_token_hint || tr("已存", "saved")}`);
      if (b.tg_chat_id_source === "panel") parts.push(tr("Chat ID 已保存", "Chat ID saved"));
      if (b.tg_api_base_source === "panel") parts.push(tr("反代已保存", "Proxy saved"));
      const fallbackNote =
        b.tg_token_has_env || b.tg_chat_id_has_env ? tr("（清除后回退到 CF Secret）", " (falls back to CF Secret)") : "";
      tgVaultNote.textContent = `${tr("已保存", "Saved")}: ${parts.join(" · ")}${fallbackNote}`;
    }

    // 3. Extra zero-dependency channels (Bark / Feishu / DingTalk / Discord / Ntfy)
    const extraUiMap: Array<{
      key: ExtraVaultChannelKey;
      tagId: string;
      barId: string;
      noteId: string;
      secLabel?: string;
    }> = [
      { key: "bark", tagId: "tag-bark-status", barId: "bark-vault-bar", noteId: "bark-vault-note" },
      { key: "feishu", tagId: "tag-feishu-status", barId: "feishu-vault-bar", noteId: "feishu-vault-note", secLabel: tr("签名", "Secret") },
      { key: "dingtalk", tagId: "tag-dingtalk-status", barId: "dingtalk-vault-bar", noteId: "dingtalk-vault-note", secLabel: tr("加签", "SEC") },
      { key: "discord", tagId: "tag-discord-status", barId: "discord-vault-bar", noteId: "discord-vault-note" },
      { key: "ntfy", tagId: "tag-ntfy-status", barId: "ntfy-vault-bar", noteId: "ntfy-vault-note", secLabel: "Token" },
      {
        key: "custom_webhook",
        tagId: "tag-webhook-status",
        barId: "webhook-vault-bar",
        noteId: "webhook-vault-note",
        secLabel: tr("请求头密钥", "Header"),
      },
    ];
    for (const item of extraUiMap) {
      const st = b.extra_channels?.[item.key];
      const tagEl = $(item.tagId);
      const barEl = $(item.barId);
      const noteEl = $(item.noteId);
      tagEl.classList.remove("qp-tag-ok", "qp-tag-warn");
      if (!st) {
        tagEl.textContent = tr("未配置", "Not set");
        barEl.hidden = true;
        continue;
      }
      if (st.decrypt_error && !st.configured) {
        tagEl.textContent = tr("密文失效", "Decrypt err");
        tagEl.classList.add("qp-tag-warn");
      } else if (st.configured) {
        const secPart = st.has_secret && item.secLabel ? ` + ${item.secLabel}` : "";
        tagEl.textContent =
          st.source === "panel"
            ? tr(`已配置 (${st.hint || "已存"}${secPart})`, `Vault (${st.hint || "saved"}${secPart})`)
            : `CF Secret${secPart}`;
        tagEl.classList.add("qp-tag-ok");
      } else {
        tagEl.textContent = tr("未配置", "Not set");
      }

      const showVault =
        st.source === "panel" ||
        st.secret_source === "panel" ||
        Boolean(st.decrypt_error) ||
        Boolean(st.secret_decrypt_error);
      barEl.hidden = !showVault;
      if (showVault) {
        const chunks: string[] = [];
        if (st.decrypt_error) chunks.push(tr("地址密文失效", "URL decrypt err"));
        else if (st.source === "panel") chunks.push(`${tr("地址", "URL")} ${st.hint || tr("已存", "saved")}`);
        if (st.secret_decrypt_error) chunks.push(tr("密钥密文失效", "Secret decrypt err"));
        else if (st.secret_source === "panel" && item.secLabel) {
          chunks.push(`${item.secLabel} ${st.secret_hint || tr("已存", "saved")}`);
        }
        const fb = st.has_env ? tr("（清除后回退到 CF Secret）", " (falls back to CF Secret)") : "";
        noteEl.textContent = `${tr("已加密保存", "Saved")}: ${chunks.join(" · ")}${fb}`;
      }
    }

    // 4. Direct SMTP vault status bar
    const smtpVaultBar = $("smtp-vault-bar");
    const smtpVaultNote = $("smtp-vault-note");
    const showSmtpVault = b.smtp_pass_source === "panel" || Boolean(b.smtp_pass_decrypt_error);
    smtpVaultBar.hidden = !showSmtpVault;
    if (showSmtpVault) {
      const fb = b.smtp_pass_has_env
        ? tr("（清除后回退到 CF Secret）", " (falls back to CF Secret)")
        : "";
      smtpVaultNote.textContent = b.smtp_pass_decrypt_error
        ? tr(
            `SMTP 授权码密文失效，请重新保存或清除${fb}`,
            `Stored SMTP password cannot be decrypted; re-save or clear${fb}`
          )
        : tr(
            `已加密保存 SMTP 密码：${b.smtp_pass_hint || "已存"}${fb}`,
            `SMTP password saved in vault: ${b.smtp_pass_hint || "saved"}${fb}`
          );
    }
  }

  // Hide AND disable From/To email fields when email channel is disabled (`none`) so native HTML5
  // constraint validation never blocks pure-IM submission on hidden email inputs.
  const isNoEmail = provider === "none";
  const isSmtp = provider === "smtp";
  const emailAddrRow = document.getElementById("email-addr-row");
  if (emailAddrRow) {
    emailAddrRow.hidden = isNoEmail;
  }
  ($("cfg-notify-from") as HTMLInputElement).disabled = isNoEmail;
  ($("cfg-notify-to") as HTMLInputElement).disabled = isNoEmail;

  const emailTplWrap = $("email-template-wrap");
  emailTplWrap.hidden = isNoEmail || provider === "console";
  ($("cfg-email-template") as HTMLSelectElement).disabled = isNoEmail || provider === "console";

  $("smtp-config-box").hidden = !isSmtp;
  (["cfg-smtp-preset", "cfg-smtp-host", "cfg-smtp-port", "cfg-smtp-security", "cfg-smtp-user", "cfg-smtp-pass"] as const).forEach(
    (id) => {
      ($(id) as HTMLInputElement | HTMLSelectElement).disabled = !isSmtp;
    }
  );

  const weeklyEnabled = ($("cfg-weekly-digest") as HTMLInputElement).checked;
  const weeklyUpdateCheck = $("cfg-weekly-digest-updates") as HTMLInputElement;
  weeklyUpdateCheck.disabled = !weeklyEnabled || !appState.projectMeta.update_check_enabled;
  $("wrap-weekly-digest-updates").hidden = !appState.projectMeta.update_check_enabled;

  const resEnabled = ($("cfg-res-alerts-enabled") as HTMLInputElement).checked;
  ([
    "cfg-res-cpu-pct",
    "cfg-res-cpu-min",
    "cfg-res-disk-pct",
    "cfg-res-inode-pct",
    "cfg-res-swap-pct",
    "cfg-res-tcp-inuse",
    "cfg-res-tcp-tw",
  ] as const).forEach((id) => {
    ($(id) as HTMLInputElement).disabled = !resEnabled;
  });

  const quietEnabled = ($("cfg-quiet-enabled") as HTMLInputElement).checked;
  (["cfg-quiet-start", "cfg-quiet-end", "cfg-quiet-tz", "cfg-quiet-allow-critical"] as const).forEach(
    (id) => {
      ($(id) as HTMLInputElement | HTMLSelectElement).disabled = !quietEnabled;
    }
  );

  const notifySubBadge = document.getElementById("subtab-notify-badge");
  const dirtyBadge = document.getElementById("notify-dirty-badge");
  if (dirtyBadge) dirtyBadge.hidden = !appState.notifyFormDirty;

  const barkEnabled = ($("cfg-notify-bark") as HTMLInputElement).checked;
  const feishuEnabled = ($("cfg-notify-feishu") as HTMLInputElement).checked;
  const dingtalkEnabled = ($("cfg-notify-dingtalk") as HTMLInputElement).checked;
  const discordEnabled = ($("cfg-notify-discord") as HTMLInputElement).checked;
  const ntfyEnabled = ($("cfg-notify-ntfy") as HTMLInputElement).checked;
  const webhookEnabled = ($("cfg-notify-webhook") as HTMLInputElement).checked;

  // Render live enabled-channel summary in the right sticky aside
  const asideSummary = document.getElementById("notify-active-summary");
  if (asideSummary) {
    if (!enabled) {
      asideSummary.innerHTML = `<span class="qp-aside-chip muted">${tr("全局推送已关闭", "Delivery paused")}</span>`;
    } else {
      const activeNames: string[] = [];
      if (provider === "cf_email") activeNames.push(tr("邮件 (CF)", "Email (CF)"));
      else if (provider === "smtp") activeNames.push("SMTP");
      else if (provider === "resend") activeNames.push("Resend");
      else if (provider === "brevo") activeNames.push("Brevo");
      else if (provider === "console") activeNames.push(tr("仅日志", "Log only"));
      if (wecomEnabled) activeNames.push(tr("企业微信", "WeCom"));
      if (telegramEnabled) activeNames.push("Telegram");
      if (barkEnabled) activeNames.push("Bark");
      if (feishuEnabled) activeNames.push(tr("飞书", "Feishu"));
      if (dingtalkEnabled) activeNames.push(tr("钉钉", "DingTalk"));
      if (discordEnabled) activeNames.push("Discord");
      if (ntfyEnabled) activeNames.push("Ntfy");
      if (webhookEnabled) activeNames.push(tr("自定义 Webhook", "Custom Webhook"));
      if (quietEnabled) {
        const qs = ($("cfg-quiet-start") as HTMLInputElement).value || "01:00";
        const qe = ($("cfg-quiet-end") as HTMLInputElement).value || "07:00";
        activeNames.push(tr(`免打扰 ${qs}-${qe}`, `Quiet ${qs}-${qe}`));
      }
      asideSummary.innerHTML =
        activeNames.length > 0
          ? activeNames.map((n) => `<span class="qp-aside-chip">${esc(n)}</span>`).join("")
          : `<span class="qp-aside-chip warn">${tr("未启用任何渠道", "No channels enabled")}</span>`;
    }
  }

  if (!enabled) {
    warnEl.hidden = true;
    if (notifySubBadge) {
      notifySubBadge.textContent = tr("已关闭", "Off");
      notifySubBadge.classList.remove("qp-subtab-badge-warn");
      notifySubBadge.hidden = false;
    }
    return;
  }

  const draftBarkUrl = ($("cfg-bark-url") as HTMLInputElement).value.trim();
  const draftFeishuUrl = ($("cfg-feishu-url") as HTMLInputElement).value.trim();
  const draftDingtalkUrl = ($("cfg-dingtalk-url") as HTMLInputElement).value.trim();
  const draftDiscordUrl = ($("cfg-discord-url") as HTMLInputElement).value.trim();
  const draftNtfyUrl = ($("cfg-ntfy-url") as HTMLInputElement).value.trim();
  const draftWebhookUrl = ($("cfg-webhook-url") as HTMLInputElement).value.trim();

  const issues: string[] = [];
  if (
    provider === "none" &&
    !wecomEnabled &&
    !telegramEnabled &&
    !barkEnabled &&
    !feishuEnabled &&
    !dingtalkEnabled &&
    !discordEnabled &&
    !ntfyEnabled &&
    !webhookEnabled
  ) {
    issues.push(
      tr(
        "当前未启用任何告警通道（请至少选择一种邮件驱动，或勾选任一即时通讯 / Webhook 通道）",
        "no alert channel is enabled (choose an email provider or enable at least one chat/webhook channel)"
      )
    );
  }

  if (provider !== "none" && provider !== "console") {
    if (cachedBindings) {
      if (provider === "cf_email" && !cachedBindings.has_cf_send_email) {
        issues.push(
          tr(
            "Worker 尚未配置 SEND_EMAIL 绑定（请在 wrangler.jsonc 添加 send_email 并重新部署）",
            "SEND_EMAIL binding is missing on Worker (add send_email in wrangler.jsonc and redeploy)"
          )
        );
      } else if (provider === "smtp") {
        const draftSmtpHost = ($("cfg-smtp-host") as HTMLInputElement).value.trim().toLowerCase();
        const draftSmtpPort = Number(($("cfg-smtp-port") as HTMLSelectElement).value || "465");
        const draftSmtpUser = ($("cfg-smtp-user") as HTMLInputElement).value.trim();
        const draftSmtpPass = ($("cfg-smtp-pass") as HTMLInputElement).value;
        const hasHost = Boolean(draftSmtpHost || cachedBindings.smtp_has_env_host);
        const hasUser = Boolean(draftSmtpUser || cachedBindings.smtp_has_env_user);
        const hasPass = Boolean(draftSmtpPass || cachedBindings.has_smtp_pass);
        if (!hasHost) {
          issues.push(tr("未填写 SMTP 服务器地址", "SMTP host is empty"));
        }
        if (!hasUser) {
          issues.push(tr("未填写 SMTP 用户名", "SMTP username is empty"));
        }
        if (!hasPass) {
          issues.push(
            cachedBindings.smtp_pass_decrypt_error
              ? tr("SMTP 面板授权码密文失效，请重新填写并保存", "stored SMTP password cannot be decrypted; re-enter and save")
              : tr("未填写 SMTP 密码/授权码", "SMTP password / app token is empty")
          );
        }
        if (
          cachedBindings.smtp_pass_source === "panel" &&
          draftSmtpHost &&
          (draftSmtpHost !== appState.savedSmtpHost || draftSmtpPort !== appState.savedSmtpPort) &&
          !draftSmtpPass
        ) {
          issues.push(
            tr(
              "变更 SMTP 服务器或端口时，保存需同次重新填写密码/授权码",
              "re-enter SMTP password when changing SMTP host or port"
            )
          );
        }
      } else if (provider === "resend" && !cachedBindings.has_resend_key) {
        issues.push(
          tr(
            "未检测到 RESEND_API_KEY Secret（可在 Cloudflare 控制台 Variables and Secrets 或 wrangler secret put 添加）",
            "RESEND_API_KEY secret is not configured"
          )
        );
      } else if (provider === "brevo" && !cachedBindings.has_brevo_key) {
        issues.push(
          tr(
            "未检测到 BREVO_API_KEY Secret（可在 Cloudflare 控制台 Variables and Secrets 或 wrangler secret put 添加）",
            "BREVO_API_KEY secret is not configured"
          )
        );
      }
    }
    if (!emailTo) {
      issues.push(tr("尚未填写收件地址", "recipient email (To) is empty"));
    }
    if (!emailFrom) {
      issues.push(tr("尚未填写发件地址", "sender email (From) is empty"));
    }
  }

  if (wecomEnabled && cachedBindings && !cachedBindings.has_wecom && !draftWecomUrl) {
    issues.push(
      cachedBindings.wecom_decrypt_error
        ? tr(
            "企业微信面板密文已因密钥变更失效，请展开重新填写 Webhook 并保存",
            "WeCom stored webhook cannot be decrypted; re-enter and save"
          )
        : tr(
            "已勾选企业微信但尚未配置 Webhook（可在下方展开面板加密配置，或在 Cloudflare 控制台添加 WECOM_WEBHOOK_URL）",
            "WeCom is enabled without a webhook URL"
          )
    );
  }
  if (telegramEnabled && cachedBindings) {
    const hasTokEffective = Boolean(cachedBindings.has_tg_token) || Boolean(draftTgToken);
    const hasChatEffective =
      Boolean(cachedBindings.tg_chat_id_has_env) || Boolean(draftTgChatId);
    if (!hasTokEffective && !hasChatEffective) {
      issues.push(
        tr(
          "已勾选 Telegram 但尚未配置 Bot Token 与 Chat ID（可在下方展开面板加密配置，或在 Cloudflare 控制台添加 Secret）",
          "Telegram is enabled without a Bot Token or Chat ID"
        )
      );
    } else if (!hasTokEffective) {
      issues.push(
        cachedBindings.tg_token_decrypt_error
          ? tr(
              "Telegram 面板 Bot Token 密文已失效，请展开重新填写并保存",
              "Telegram stored Bot Token cannot be decrypted; re-enter and save"
            )
          : tr(
              "已勾选 Telegram 但缺少 Bot Token（可在下方展开填写或配置 TG_BOT_TOKEN Secret）",
              "Telegram is missing a Bot Token"
            )
      );
    } else if (!hasChatEffective) {
      issues.push(
        tr(
          "已勾选 Telegram 但缺少目标 Chat ID（可在下方展开填写或配置 TG_CHAT_ID Secret）",
          "Telegram is missing a Chat ID"
        )
      );
    }
  }

  // Mirror server-side P0-2 anti-exfiltration guardrail for custom TG proxy changes
  const isCustomDraftBase = Boolean(draftTgApiBase && draftTgApiBase !== "https://api.telegram.org");
  if (isCustomDraftBase && draftTgApiBase !== appState.savedTgApiBase && !draftTgToken) {
    issues.push(
      tr(
        "变更自定义 Telegram API 反代基址时，保存需同次重新填写 Bot Token",
        "re-enter Bot Token when changing the custom Telegram API proxy URL"
      )
    );
  }

  const extraChecks: Array<{
    key: ExtraVaultChannelKey;
    label: string;
    on: boolean;
    draft: string;
  }> = [
    { key: "bark", label: "Bark", on: barkEnabled, draft: draftBarkUrl },
    { key: "feishu", label: tr("飞书", "Feishu"), on: feishuEnabled, draft: draftFeishuUrl },
    { key: "dingtalk", label: tr("钉钉", "DingTalk"), on: dingtalkEnabled, draft: draftDingtalkUrl },
    { key: "discord", label: "Discord", on: discordEnabled, draft: draftDiscordUrl },
    { key: "ntfy", label: "Ntfy", on: ntfyEnabled, draft: draftNtfyUrl },
    { key: "custom_webhook", label: tr("自定义 Webhook", "Custom Webhook"), on: webhookEnabled, draft: draftWebhookUrl },
  ];
  for (const ec of extraChecks) {
    const st = cachedBindings?.extra_channels?.[ec.key];
    if (ec.on && st && !st.configured && !ec.draft) {
      issues.push(
        st.decrypt_error
          ? tr(
              `${ec.label} 面板密文已失效，请展开重新填写并保存`,
              `${ec.label} stored credential cannot be decrypted; re-enter and save`
            )
          : tr(
              `已勾选 ${ec.label} 但尚未配置推送地址（请在下方展开加密填写）`,
              `${ec.label} is enabled without a webhook / push URL`
            )
      );
    }
  }

  if (issues.length === 0) {
    warnEl.hidden = true;
    if (notifySubBadge) notifySubBadge.hidden = true;
    return;
  }

  warnEl.textContent = tr(`请补齐配置：${issues.join("；")}。`, `Incomplete settings: ${issues.join("; ")}.`);
  warnEl.hidden = false;
  if (notifySubBadge) {
    notifySubBadge.textContent = tr("待补齐", "Check");
    notifySubBadge.classList.add("qp-subtab-badge-warn");
    notifySubBadge.hidden = false;
  }
}

export function renderCronHealth(health?: CronHealthInfo): void {
  if (health) appState.lastCronHealth = health;
  const h = health ?? appState.lastCronHealth;
  const hourlyEl = $("cron-last-hourly");
  const dailyEl = $("cron-last-daily");
  const badgeEl = $("cron-health-badge");
  if (!hourlyEl || !dailyEl || !badgeEl) return;

  const lastHourly = h?.last_hourly_rollup || 0;
  const lastDaily = (h?.last_daily_maint || "").trim();

  hourlyEl.textContent =
    lastHourly > 0
      ? `${fmtTimeCN(lastHourly, true)} (UTC+8)`
      : tr("等待首个整点触发", "Awaiting first hourly rollup");
  dailyEl.textContent = lastDaily || tr("等待每日 09:00 后触发", "Awaiting daily 09:00 run");
  const weeklyEl = document.getElementById("cron-last-weekly");
  if (weeklyEl) {
    const lastWeekly = (h?.last_weekly_digest || "").trim();
    weeklyEl.textContent = lastWeekly
      ? tr(`已发送 · ${lastWeekly}`, `Sent · ${lastWeekly}`)
      : tr("尚未发送", "Not sent yet");
  }

  const staleSec = lastHourly > 0 ? Math.max(0, appState.serverTimeSec - lastHourly) : Infinity;
  const subDot = document.getElementById("subtab-cron-dot");
  if (lastHourly > 0 && staleSec <= 7500) {
    badgeEl.textContent = tr("● 运行正常", "● Healthy");
    badgeEl.className = "qp-status-pill qp-status-online";
    if (subDot) subDot.className = "qp-subtab-dot is-ok";
  } else if (lastHourly > 0) {
    badgeEl.textContent = tr(
      `⚠ 距上次归档已 ${Math.round(staleSec / 3600)}h`,
      `⚠ Stale (${Math.round(staleSec / 3600)}h ago)`
    );
    badgeEl.className = "qp-status-pill qp-status-offline";
    if (subDot) subDot.className = "qp-subtab-dot is-warn";
  } else {
    badgeEl.textContent = tr("○ 待首次归档", "○ Pending first rollup");
    badgeEl.className = "qp-status-pill qp-status-pending";
    if (subDot) subDot.className = "qp-subtab-dot";
  }
}

export async function loadNotifySettingsForm(force = false): Promise<void> {
  if (appState.settingsLoadPromise && !force) return appState.settingsLoadPromise;
  const run = async () => {
    try {
      const resp = await fetch("/api/v1/settings");
      if (resp.status === 401) {
        shellHooks.showAuthScreen();
        return;
      }
      if (!resp.ok) return;
      const data = (await resp.json()) as SettingsResponse;
      if (data.worker_version) setWorkerVersion(data.worker_version);
      if (data.project) {
        appState.projectMeta = data.project;
        renderProjectLinks();
      }
      appState.customReportOrigin = (data.notify.customReportOrigin || "").trim().replace(/\/+$/, "");
      appState.cachedBindings = data.bindings || null;
      appState.savedTgApiBase = (data.notify.tgApiBase || "").trim().replace(/\/+$/, "");
      appState.savedSmtpHost = (data.notify.smtpHost || "").trim().toLowerCase();
      appState.savedSmtpPort = Number(data.notify.smtpPort || 465);

      // Preserve unsaved user drafts across manage sub-tab switches unless explicitly forced
      if (force || !appState.notifyFormDirty || !appState.notifySettingsLoaded) {
        ($("cfg-notify-enabled") as HTMLInputElement).checked = data.notify.enabled;
        ($("cfg-alert-locale") as HTMLSelectElement).value =
          data.notify.alertLocale === "en" ? "en" : "zh";
        ($("cfg-notify-provider") as HTMLSelectElement).value = data.notify.provider || "console";
        ($("cfg-email-template") as HTMLSelectElement).value =
          data.notify.emailTemplate || "plain_standard";
        ($("cfg-smtp-preset") as HTMLSelectElement).value = "";
        ($("cfg-smtp-host") as HTMLInputElement).value = data.notify.smtpHost || "";
        ($("cfg-smtp-port") as HTMLSelectElement).value = String(data.notify.smtpPort || 465);
        ($("cfg-smtp-security") as HTMLSelectElement).value =
          data.notify.smtpSecurity === "starttls" ? "starttls" : "tls";
        ($("cfg-smtp-user") as HTMLInputElement).value = data.notify.smtpUser || "";
        ($("cfg-smtp-pass") as HTMLInputElement).value = "";
        ($("cfg-notify-from") as HTMLInputElement).value = data.notify.emailFrom || "";
        ($("cfg-notify-to") as HTMLInputElement).value = data.notify.emailTo || "";
        ($("cfg-notify-wecom") as HTMLInputElement).checked = Boolean(data.notify.wecomEnabled);
        ($("cfg-notify-telegram") as HTMLInputElement).checked = Boolean(data.notify.telegramEnabled);
        ($("cfg-notify-bark") as HTMLInputElement).checked = Boolean(data.notify.barkEnabled);
        ($("cfg-notify-feishu") as HTMLInputElement).checked = Boolean(data.notify.feishuEnabled);
        ($("cfg-notify-dingtalk") as HTMLInputElement).checked = Boolean(data.notify.dingtalkEnabled);
        ($("cfg-notify-discord") as HTMLInputElement).checked = Boolean(data.notify.discordEnabled);
        ($("cfg-notify-ntfy") as HTMLInputElement).checked = Boolean(data.notify.ntfyEnabled);
        ($("cfg-notify-webhook") as HTMLInputElement).checked = Boolean(
          data.notify.customWebhookEnabled
        );
        ($("cfg-webhook-preset") as HTMLSelectElement).value = "";
        ($("cfg-webhook-content-type") as HTMLSelectElement).value =
          data.notify.customWebhookContentType === "application/x-www-form-urlencoded"
            ? "application/x-www-form-urlencoded"
            : "application/json";
        ($("cfg-webhook-template") as HTMLTextAreaElement).value =
          data.notify.customWebhookBodyTemplate || DEFAULT_CUSTOM_WEBHOOK_TEMPLATE;
        ($("cfg-webhook-header-name") as HTMLInputElement).value =
          data.notify.customWebhookHeaderName || "";
        ($("cfg-webhook-url") as HTMLInputElement).value = "";
        ($("cfg-webhook-header-value") as HTMLInputElement).value = "";
        ($("cfg-weekly-digest") as HTMLInputElement).checked = Boolean(
          data.notify.weeklyDigestEnabled
        );
        ($("cfg-weekly-digest-updates") as HTMLInputElement).checked = Boolean(
          data.notify.weeklyDigestCheckUpdates
        );
        ($("cfg-wecom-url") as HTMLInputElement).value = "";
        ($("cfg-tg-token") as HTMLInputElement).value = "";
        ($("cfg-bark-url") as HTMLInputElement).value = "";
        ($("cfg-feishu-url") as HTMLInputElement).value = "";
        ($("cfg-feishu-secret") as HTMLInputElement).value = "";
        ($("cfg-dingtalk-url") as HTMLInputElement).value = "";
        ($("cfg-dingtalk-secret") as HTMLInputElement).value = "";
        ($("cfg-discord-url") as HTMLInputElement).value = "";
        ($("cfg-ntfy-url") as HTMLInputElement).value = "";
        ($("cfg-ntfy-token") as HTMLInputElement).value = "";
        ($("cfg-tg-chat-id") as HTMLInputElement).value = data.notify.tgChatId || "";
        ($("cfg-tg-api-base") as HTMLInputElement).value = data.notify.tgApiBase || "";
        ($("cfg-res-alerts-enabled") as HTMLInputElement).checked = Boolean(
          data.notify.resourceAlertsEnabled
        );
        ($("cfg-res-cpu-pct") as HTMLInputElement).value = String(data.notify.cpuAlertPct ?? 90);
        ($("cfg-res-cpu-min") as HTMLInputElement).value = String(data.notify.cpuAlertMinutes ?? 5);
        ($("cfg-res-disk-pct") as HTMLInputElement).value = String(data.notify.diskAlertPct ?? 90);
        ($("cfg-res-inode-pct") as HTMLInputElement).value = String(data.notify.inodeAlertPct ?? 90);
        ($("cfg-res-swap-pct") as HTMLInputElement).value = String(data.notify.swapAlertPct ?? 85);
        ($("cfg-res-tcp-inuse") as HTMLInputElement).value = String(
          data.notify.tcpInuseAlertThreshold ?? 0
        );
        ($("cfg-res-tcp-tw") as HTMLInputElement).value = String(
          data.notify.tcpTwAlertThreshold ?? 0
        );
        ($("cfg-quiet-enabled") as HTMLInputElement).checked = Boolean(
          data.notify.quietHoursEnabled
        );
        ($("cfg-quiet-start") as HTMLInputElement).value = data.notify.quietHoursStart || "01:00";
        ($("cfg-quiet-end") as HTMLInputElement).value = data.notify.quietHoursEnd || "07:00";
        const qTzSel = $("cfg-quiet-tz") as HTMLSelectElement;
        const qTzVal = String(
          typeof data.notify.quietHoursTzOffsetMin === "number"
            ? data.notify.quietHoursTzOffsetMin
            : 480
        );
        if (!Array.from(qTzSel.options).some((opt) => opt.value === qTzVal)) {
          const customOpt = document.createElement("option");
          customOpt.value = qTzVal;
          customOpt.textContent = `${fmtTzOffset(Number(qTzVal))} ${tr("(自定义)", "(custom)")}`;
          qTzSel.appendChild(customOpt);
        }
        qTzSel.value = qTzVal;
        ($("cfg-quiet-allow-critical") as HTMLInputElement).checked =
          data.notify.quietHoursAllowCritical !== false;
        ($("cfg-custom-report-origin") as HTMLInputElement).value =
          data.notify.customReportOrigin || "";
        [
          "cfg-smtp-pass",
          "cfg-wecom-url",
          "cfg-tg-token",
          "cfg-bark-url",
          "cfg-feishu-url",
          "cfg-feishu-secret",
          "cfg-dingtalk-url",
          "cfg-dingtalk-secret",
          "cfg-discord-url",
          "cfg-ntfy-url",
          "cfg-ntfy-token",
          "cfg-webhook-url",
          "cfg-webhook-header-value",
        ].forEach(resetSecretVisibility);
        appState.notifyFormDirty = false;
        appState.notifySettingsLoaded = true;

        // Auto-expand details drawer if user enabled channel without credentials or decrypt error occurred
        const b = appState.cachedBindings;
        if (b && ((data.notify.wecomEnabled && !b.has_wecom) || b.wecom_decrypt_error)) {
          ($("wecom-cred-details") as HTMLDetailsElement).open = true;
        }
        if (b && ((data.notify.telegramEnabled && !b.has_telegram) || b.tg_token_decrypt_error)) {
          ($("tg-cred-details") as HTMLDetailsElement).open = true;
        }
        const whStatus = b?.extra_channels?.custom_webhook;
        if (
          whStatus &&
          ((data.notify.customWebhookEnabled && !whStatus.configured) || whStatus.decrypt_error)
        ) {
          ($("webhook-cred-details") as HTMLDetailsElement).open = true;
        }
      }

      renderNotifyBindingWarning();
      renderCronHealth(data.cron_health);
      renderSystemCheatsheet();
    } catch {
      // ignore transient error
    }
  };
  const task = run().finally(() => {
    if (appState.settingsLoadPromise === task) {
      appState.settingsLoadPromise = null;
    }
  });
  appState.settingsLoadPromise = task;
  return task;
}

export function wireManageNotifyEvents(): void {
  // Live binding/recipient validation & dirty-draft tracking in notification settings form
  [
    "cfg-notify-enabled",
    "cfg-alert-locale",
    "cfg-notify-provider",
    "cfg-email-template",
    "cfg-smtp-host",
    "cfg-smtp-port",
    "cfg-smtp-security",
    "cfg-smtp-user",
    "cfg-smtp-pass",
    "cfg-notify-from",
    "cfg-notify-to",
    "cfg-notify-wecom",
    "cfg-notify-telegram",
    "cfg-notify-bark",
    "cfg-notify-feishu",
    "cfg-notify-dingtalk",
    "cfg-notify-discord",
    "cfg-notify-ntfy",
    "cfg-notify-webhook",
    "cfg-webhook-content-type",
    "cfg-webhook-template",
    "cfg-webhook-header-name",
    "cfg-webhook-header-value",
    "cfg-webhook-url",
    "cfg-weekly-digest",
    "cfg-weekly-digest-updates",
    "cfg-wecom-url",
    "cfg-tg-token",
    "cfg-tg-chat-id",
    "cfg-tg-api-base",
    "cfg-bark-url",
    "cfg-feishu-url",
    "cfg-feishu-secret",
    "cfg-dingtalk-url",
    "cfg-dingtalk-secret",
    "cfg-discord-url",
    "cfg-ntfy-url",
    "cfg-ntfy-token",
    "cfg-res-alerts-enabled",
    "cfg-res-cpu-pct",
    "cfg-res-cpu-min",
    "cfg-res-disk-pct",
    "cfg-res-inode-pct",
    "cfg-res-swap-pct",
    "cfg-res-tcp-inuse",
    "cfg-res-tcp-tw",
    "cfg-quiet-enabled",
    "cfg-quiet-start",
    "cfg-quiet-end",
    "cfg-quiet-tz",
    "cfg-quiet-allow-critical",
    "cfg-custom-report-origin",
  ].forEach((id) => {
    const el = $(id);
    const onDirty = () => {
      appState.notifyFormDirty = true;
      renderNotifyBindingWarning();
    };
    el.addEventListener("change", onDirty);
    el.addEventListener("input", onDirty);
  });

  // Switching email provider to Direct SMTP auto-selects Card HTML when currently on default plain_standard
  $("cfg-notify-provider").addEventListener("change", () => {
    const prov = ($("cfg-notify-provider") as HTMLSelectElement).value;
    const tplSel = $("cfg-email-template") as HTMLSelectElement;
    if (prov === "smtp" && tplSel.value === "plain_standard") {
      tplSel.value = "card_html";
    }
    renderNotifyBindingWarning();
  });

  // Quick-fill SMTP provider presets & auto-sync port <-> encryption mode
  $("cfg-smtp-preset").addEventListener("change", () => {
    const presetKey = ($("cfg-smtp-preset") as HTMLSelectElement).value;
    if (!presetKey) return;
    const preset = SMTP_PRESETS[presetKey];
    if (preset) {
      ($("cfg-smtp-host") as HTMLInputElement).value = preset.host;
      ($("cfg-smtp-port") as HTMLSelectElement).value = String(preset.port);
      ($("cfg-smtp-security") as HTMLSelectElement).value = preset.security;
      appState.notifyFormDirty = true;
      renderNotifyBindingWarning();
    } else if (presetKey === "custom") {
      ($("cfg-smtp-host") as HTMLInputElement).focus();
    }
  });
  $("cfg-smtp-port").addEventListener("change", () => {
    const port = Number(($("cfg-smtp-port") as HTMLSelectElement).value || "465");
    ($("cfg-smtp-security") as HTMLSelectElement).value = port === 465 ? "tls" : "starttls";
    renderNotifyBindingWarning();
  });
  $("cfg-smtp-security").addEventListener("change", () => {
    const sec = ($("cfg-smtp-security") as HTMLSelectElement).value;
    const portSel = $("cfg-smtp-port") as HTMLSelectElement;
    if (sec === "tls" && portSel.value !== "465") {
      portSel.value = "465";
    } else if (sec === "starttls" && portSel.value === "465") {
      portSel.value = "587";
    }
    renderNotifyBindingWarning();
  });

  // Quick-fill Custom Webhook template presets
  $("cfg-webhook-preset").addEventListener("change", () => {
    const presetKey = ($("cfg-webhook-preset") as HTMLSelectElement).value;
    const preset = WEBHOOK_PRESETS[presetKey];
    if (!preset) return;
    ($("cfg-webhook-content-type") as HTMLSelectElement).value = preset.contentType;
    ($("cfg-webhook-template") as HTMLTextAreaElement).value = preset.template;
    appState.notifyFormDirty = true;
    renderNotifyBindingWarning();
  });

  // Clear panel-encrypted SMTP password
  $("btn-clear-smtp-pass").addEventListener("click", async () => {
    const btn = $("btn-clear-smtp-pass") as HTMLButtonElement;
    if (btn.disabled) return;
    const fb = appState.cachedBindings?.smtp_pass_has_env
      ? tr("清除后将回退使用环境变量中的 SMTP_PASS。", "It will fall back to the SMTP_PASS environment secret.")
      : tr("清除后需重新填写授权码才能继续使用 SMTP 发送。", "You will need to re-enter an SMTP password to keep sending.");
    if (!window.confirm(tr(`确定清除已保存的 SMTP 密码/授权码吗？\n${fb}`, `Clear saved SMTP password?\n${fb}`))) {
      return;
    }
    btn.disabled = true;
    try {
      const resp = await fetch("/api/v1/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearSmtpPass: true }),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & { error?: string };
      if (resp.ok && res.ok) {
        if (res.bindings) appState.cachedBindings = res.bindings;
        ($("cfg-smtp-pass") as HTMLInputElement).value = "";
        resetSecretVisibility("cfg-smtp-pass");
        setNotifyMsg(tr("✓ 已清除 SMTP 面板凭证", "✓ SMTP password cleared"), "ok");
        renderNotifyBindingWarning();
        void shellHooks.refreshOverview();
      } else {
        setNotifyMsg(res.error || tr("清除失败", "Failed to clear"), "error");
      }
    } catch {
      setNotifyMsg(tr("网络异常，清除失败", "Network error"), "error");
    } finally {
      btn.disabled = false;
    }
  });

  // Auto-open credential panel when toggling on an unconfigured IM channel
  $("cfg-notify-wecom").addEventListener("change", () => {
    const checked = ($("cfg-notify-wecom") as HTMLInputElement).checked;
    if (checked && appState.cachedBindings && !appState.cachedBindings.has_wecom) {
      ($("wecom-cred-details") as HTMLDetailsElement).open = true;
    }
  });
  $("cfg-notify-telegram").addEventListener("change", () => {
    const checked = ($("cfg-notify-telegram") as HTMLInputElement).checked;
    if (checked && appState.cachedBindings && !appState.cachedBindings.has_telegram) {
      ($("tg-cred-details") as HTMLDetailsElement).open = true;
    }
  });
  (
    [
      ["cfg-notify-bark", "bark", "bark-cred-details"],
      ["cfg-notify-feishu", "feishu", "feishu-cred-details"],
      ["cfg-notify-dingtalk", "dingtalk", "dingtalk-cred-details"],
      ["cfg-notify-discord", "discord", "discord-cred-details"],
      ["cfg-notify-ntfy", "ntfy", "ntfy-cred-details"],
      ["cfg-notify-webhook", "custom_webhook", "webhook-cred-details"],
    ] as Array<[string, ExtraVaultChannelKey, string]>
  ).forEach(([chkId, key, detailsId]) => {
    $(chkId).addEventListener("change", () => {
      const checked = ($(chkId) as HTMLInputElement).checked;
      if (checked && !appState.cachedBindings?.extra_channels?.[key]?.configured) {
        ($(detailsId) as HTMLDetailsElement).open = true;
      }
    });
  });

  // Accessible show/hide toggles for write-only secret inputs
  document.querySelectorAll<HTMLButtonElement>("[data-toggle-secret]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.toggleSecret;
      if (!targetId) return;
      const input = document.getElementById(targetId) as HTMLInputElement | null;
      if (!input) return;
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      btn.setAttribute("aria-pressed", String(!showing));
      btn.textContent = showing ? tr("显示", "Show") : tr("隐藏", "Hide");
    });
  });

  // Clear panel-encrypted WeCom credential
  $("btn-clear-wecom").addEventListener("click", async () => {
    const btn = $("btn-clear-wecom") as HTMLButtonElement;
    if (btn.disabled) return;
    const fallbackMsg = appState.cachedBindings?.wecom_has_env
      ? tr("清除后将回退使用环境变量中的 WECOM_WEBHOOK_URL。", "It will fall back to the WECOM_WEBHOOK_URL environment secret.")
      : tr("清除后需重新填写才能继续推送企业微信告警。", "You will need to re-enter it to keep delivering WeCom alerts.");
    if (!window.confirm(tr(`确定清除已保存的企业微信 Webhook 吗？\n${fallbackMsg}`, `Clear the saved WeCom webhook?\n${fallbackMsg}`))) return;

    btn.disabled = true;
    try {
      const resp = await fetch("/api/v1/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearWecomWebhook: true }),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & {
        error?: string;
      };
      if (resp.ok && res.ok) {
        if (res.bindings) appState.cachedBindings = res.bindings;
        ($("cfg-wecom-url") as HTMLInputElement).value = "";
        resetSecretVisibility("cfg-wecom-url");
        setNotifyMsg(tr("✓ 已清除企业微信凭证", "✓ WeCom credentials cleared"), "ok");
        renderNotifyBindingWarning();
        void shellHooks.refreshOverview();
      } else {
        setNotifyMsg(res.error || tr("清除失败", "Failed to clear"), "error");
      }
    } catch {
      setNotifyMsg(tr("网络异常，清除失败", "Network error"), "error");
    } finally {
      btn.disabled = false;
    }
  });

  // Clear panel-stored Telegram credentials
  $("btn-clear-tg").addEventListener("click", async () => {
    const btn = $("btn-clear-tg") as HTMLButtonElement;
    if (btn.disabled) return;
    const fallbackMsg =
      appState.cachedBindings?.tg_token_has_env || appState.cachedBindings?.tg_chat_id_has_env
        ? tr("清除后将回退使用环境变量中的 Telegram Secret。", "It will fall back to Cloudflare Secrets.")
        : tr("清除后需重新填写才能继续推送 Telegram 告警。", "You will need to re-enter them to keep delivering Telegram alerts.");
    if (!window.confirm(tr(`确定清除已保存的 Telegram 凭证吗？\n${fallbackMsg}`, `Clear saved Telegram credentials?\n${fallbackMsg}`))) {
      return;
    }

    btn.disabled = true;
    try {
      const resp = await fetch("/api/v1/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearTgBotToken: true, clearTgChatId: true, tgApiBase: "" }),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & {
        error?: string;
      };
      if (resp.ok && res.ok) {
        if (res.bindings) appState.cachedBindings = res.bindings;
        appState.savedTgApiBase = "";
        ($("cfg-tg-token") as HTMLInputElement).value = "";
        ($("cfg-tg-chat-id") as HTMLInputElement).value = "";
        ($("cfg-tg-api-base") as HTMLInputElement).value = "";
        resetSecretVisibility("cfg-tg-token");
        setNotifyMsg(tr("✓ 已清除 Telegram 凭证", "✓ Telegram credentials cleared"), "ok");
        renderNotifyBindingWarning();
        void shellHooks.refreshOverview();
      } else {
        setNotifyMsg(res.error || tr("清除失败", "Failed to clear"), "error");
      }
    } catch {
      setNotifyMsg(tr("网络异常，清除失败", "Network error"), "error");
    } finally {
      btn.disabled = false;
    }
  });

  // Clear panel-stored Bark / Feishu / DingTalk / Discord / Ntfy / Custom Webhook credentials
  (
    [
      {
        btnId: "btn-clear-bark",
        label: "Bark",
        key: "bark" as ExtraVaultChannelKey,
        body: { clearBarkWebhook: true },
        inputs: ["cfg-bark-url"],
      },
      {
        btnId: "btn-clear-feishu",
        label: "飞书",
        key: "feishu" as ExtraVaultChannelKey,
        body: { clearFeishuWebhook: true, clearFeishuSignSecret: true },
        inputs: ["cfg-feishu-url", "cfg-feishu-secret"],
      },
      {
        btnId: "btn-clear-dingtalk",
        label: "钉钉",
        key: "dingtalk" as ExtraVaultChannelKey,
        body: { clearDingtalkWebhook: true, clearDingtalkSignSecret: true },
        inputs: ["cfg-dingtalk-url", "cfg-dingtalk-secret"],
      },
      {
        btnId: "btn-clear-discord",
        label: "Discord",
        key: "discord" as ExtraVaultChannelKey,
        body: { clearDiscordWebhook: true },
        inputs: ["cfg-discord-url"],
      },
      {
        btnId: "btn-clear-ntfy",
        label: "Ntfy",
        key: "ntfy" as ExtraVaultChannelKey,
        body: { clearNtfyTopic: true, clearNtfyToken: true },
        inputs: ["cfg-ntfy-url", "cfg-ntfy-token"],
      },
      {
        btnId: "btn-clear-webhook",
        label: "自定义 Webhook",
        key: "custom_webhook" as ExtraVaultChannelKey,
        body: { clearCustomWebhookUrl: true, clearCustomWebhookHeaderValue: true },
        inputs: ["cfg-webhook-url", "cfg-webhook-header-value"],
      },
    ] as const
  ).forEach((cfg) => {
    $(cfg.btnId).addEventListener("click", async () => {
      const btn = $(cfg.btnId) as HTMLButtonElement;
      if (btn.disabled) return;
      const label =
        cfg.key === "feishu"
          ? tr("飞书", "Feishu")
          : cfg.key === "dingtalk"
            ? tr("钉钉", "DingTalk")
            : cfg.key === "custom_webhook"
              ? tr("自定义 Webhook", "Custom Webhook")
              : cfg.label;
      const hasEnv = appState.cachedBindings?.extra_channels?.[cfg.key]?.has_env;
      const fb = hasEnv
        ? tr(`清除后将回退使用环境变量中的 ${label} Secret。`, `It will fall back to the ${label} environment secret.`)
        : tr(`清除后需重新填写才能继续推送 ${label} 告警。`, `You will need to re-enter it to keep delivering ${label} alerts.`);
      if (!window.confirm(tr(`确定清除已保存的 ${label} 凭证吗？\n${fb}`, `Clear saved ${label} credentials?\n${fb}`))) return;

      btn.disabled = true;
      try {
        const resp = await fetch("/api/v1/settings", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(cfg.body),
        });
        const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & {
          error?: string;
        };
        if (resp.ok && res.ok) {
          if (res.bindings) appState.cachedBindings = res.bindings;
          cfg.inputs.forEach((inId) => {
            ($(inId) as HTMLInputElement).value = "";
            resetSecretVisibility(inId);
          });
          setNotifyMsg(tr(`✓ 已清除 ${label} 凭证`, `✓ ${label} credentials cleared`), "ok");
          renderNotifyBindingWarning();
          void shellHooks.refreshOverview();
        } else {
          setNotifyMsg(res.error || tr("清除失败", "Failed to clear"), "error");
        }
      } catch {
        setNotifyMsg(tr("网络异常，清除失败", "Network error"), "error");
      } finally {
        btn.disabled = false;
      }
    });
  });

  // Notification settings form submit
  $("notify-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const saveBtn = $("btn-save-notify") as HTMLButtonElement;
    if (saveBtn.disabled) return;
    saveBtn.disabled = true;

    const provider = ($("cfg-notify-provider") as HTMLSelectElement).value;
    const emailTemplate = ($("cfg-email-template") as HTMLSelectElement).value;
    const smtpHost = ($("cfg-smtp-host") as HTMLInputElement).value.trim();
    const smtpPort = Number(($("cfg-smtp-port") as HTMLSelectElement).value || "465");
    const smtpSecurity = ($("cfg-smtp-security") as HTMLSelectElement).value;
    const smtpUser = ($("cfg-smtp-user") as HTMLInputElement).value.trim();
    const smtpPass = ($("cfg-smtp-pass") as HTMLInputElement).value;
    const wecomWebhookUrl = ($("cfg-wecom-url") as HTMLInputElement).value.trim();
    const tgBotToken = ($("cfg-tg-token") as HTMLInputElement).value.trim();
    const tgChatId = ($("cfg-tg-chat-id") as HTMLInputElement).value.trim();
    const tgApiBase = ($("cfg-tg-api-base") as HTMLInputElement).value.trim();
    const barkWebhookUrl = ($("cfg-bark-url") as HTMLInputElement).value.trim();
    const feishuWebhookUrl = ($("cfg-feishu-url") as HTMLInputElement).value.trim();
    const feishuSignSecret = ($("cfg-feishu-secret") as HTMLInputElement).value.trim();
    const dingtalkWebhookUrl = ($("cfg-dingtalk-url") as HTMLInputElement).value.trim();
    const dingtalkSignSecret = ($("cfg-dingtalk-secret") as HTMLInputElement).value.trim();
    const discordWebhookUrl = ($("cfg-discord-url") as HTMLInputElement).value.trim();
    const ntfyTopicUrl = ($("cfg-ntfy-url") as HTMLInputElement).value.trim();
    const ntfyToken = ($("cfg-ntfy-token") as HTMLInputElement).value.trim();
    const customWebhookUrl = ($("cfg-webhook-url") as HTMLInputElement).value.trim();
    const customWebhookHeaderValue = ($("cfg-webhook-header-value") as HTMLInputElement).value.trim();

    const payload: Record<string, unknown> = {
      enabled: ($("cfg-notify-enabled") as HTMLInputElement).checked,
      alertLocale: ($("cfg-alert-locale") as HTMLSelectElement).value === "en" ? "en" : "zh",
      provider,
      emailTemplate,
      wecomEnabled: ($("cfg-notify-wecom") as HTMLInputElement).checked,
      telegramEnabled: ($("cfg-notify-telegram") as HTMLInputElement).checked,
      barkEnabled: ($("cfg-notify-bark") as HTMLInputElement).checked,
      feishuEnabled: ($("cfg-notify-feishu") as HTMLInputElement).checked,
      dingtalkEnabled: ($("cfg-notify-dingtalk") as HTMLInputElement).checked,
      discordEnabled: ($("cfg-notify-discord") as HTMLInputElement).checked,
      ntfyEnabled: ($("cfg-notify-ntfy") as HTMLInputElement).checked,
      customWebhookEnabled: ($("cfg-notify-webhook") as HTMLInputElement).checked,
      customWebhookContentType: ($("cfg-webhook-content-type") as HTMLSelectElement).value,
      customWebhookBodyTemplate: ($("cfg-webhook-template") as HTMLTextAreaElement).value,
      customWebhookHeaderName: ($("cfg-webhook-header-name") as HTMLInputElement).value.trim(),
      weeklyDigestEnabled: ($("cfg-weekly-digest") as HTMLInputElement).checked,
      weeklyDigestCheckUpdates: ($("cfg-weekly-digest-updates") as HTMLInputElement).checked,
      tgChatId,
      tgApiBase,
      resourceAlertsEnabled: ($("cfg-res-alerts-enabled") as HTMLInputElement).checked,
      cpuAlertPct: Number(($("cfg-res-cpu-pct") as HTMLInputElement).value),
      cpuAlertMinutes: Number(($("cfg-res-cpu-min") as HTMLInputElement).value),
      diskAlertPct: Number(($("cfg-res-disk-pct") as HTMLInputElement).value),
      inodeAlertPct: Number(($("cfg-res-inode-pct") as HTMLInputElement).value),
      swapAlertPct: Number(($("cfg-res-swap-pct") as HTMLInputElement).value),
      tcpInuseAlertThreshold: Number(($("cfg-res-tcp-inuse") as HTMLInputElement).value || "0"),
      tcpTwAlertThreshold: Number(($("cfg-res-tcp-tw") as HTMLInputElement).value || "0"),
      quietHoursEnabled: ($("cfg-quiet-enabled") as HTMLInputElement).checked,
      quietHoursStart: ($("cfg-quiet-start") as HTMLInputElement).value || "01:00",
      quietHoursEnd: ($("cfg-quiet-end") as HTMLInputElement).value || "07:00",
      quietHoursTzOffsetMin: Number(($("cfg-quiet-tz") as HTMLSelectElement).value || "480"),
      quietHoursAllowCritical: ($("cfg-quiet-allow-critical") as HTMLInputElement).checked,
      customReportOrigin: ($("cfg-custom-report-origin") as HTMLInputElement).value.trim(),
    };
    if (provider !== "none") {
      payload.emailFrom = ($("cfg-notify-from") as HTMLInputElement).value.trim();
      payload.emailTo = ($("cfg-notify-to") as HTMLInputElement).value.trim();
    }
    if (provider === "smtp") {
      payload.smtpHost = smtpHost;
      payload.smtpPort = smtpPort;
      payload.smtpSecurity = smtpSecurity;
      payload.smtpUser = smtpUser;
      if (smtpPass) payload.smtpPass = smtpPass;
    }
    if (wecomWebhookUrl) payload.wecomWebhookUrl = wecomWebhookUrl;
    if (tgBotToken) payload.tgBotToken = tgBotToken;
    if (barkWebhookUrl) payload.barkWebhookUrl = barkWebhookUrl;
    if (feishuWebhookUrl) payload.feishuWebhookUrl = feishuWebhookUrl;
    if (feishuSignSecret) payload.feishuSignSecret = feishuSignSecret;
    if (dingtalkWebhookUrl) payload.dingtalkWebhookUrl = dingtalkWebhookUrl;
    if (dingtalkSignSecret) payload.dingtalkSignSecret = dingtalkSignSecret;
    if (discordWebhookUrl) payload.discordWebhookUrl = discordWebhookUrl;
    if (ntfyTopicUrl) payload.ntfyTopicUrl = ntfyTopicUrl;
    if (ntfyToken) payload.ntfyToken = ntfyToken;
    if (customWebhookUrl) payload.customWebhookUrl = customWebhookUrl;
    if (customWebhookHeaderValue) payload.customWebhookHeaderValue = customWebhookHeaderValue;

    const anyNewSecret = Boolean(
      (provider === "smtp" && smtpPass) ||
        wecomWebhookUrl ||
        tgBotToken ||
        barkWebhookUrl ||
        feishuWebhookUrl ||
        feishuSignSecret ||
        dingtalkWebhookUrl ||
        dingtalkSignSecret ||
        discordWebhookUrl ||
        ntfyTopicUrl ||
        ntfyToken ||
        customWebhookUrl ||
        customWebhookHeaderValue
    );

    try {
      const resp = await fetch("/api/v1/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const res = (await resp.json().catch(() => ({ ok: false }))) as SettingsResponse & {
        error?: string;
      };
      if (resp.ok && res.ok) {
        if (res.bindings) appState.cachedBindings = res.bindings;
        appState.savedTgApiBase = (res.notify?.tgApiBase || "").trim().replace(/\/+$/, "");
        appState.savedSmtpHost = (res.notify?.smtpHost || "").trim().toLowerCase();
        appState.savedSmtpPort = Number(res.notify?.smtpPort || 465);
        appState.customReportOrigin = (res.notify?.customReportOrigin || "").trim().replace(/\/+$/, "");
        [
          "cfg-smtp-pass",
          "cfg-wecom-url",
          "cfg-tg-token",
          "cfg-bark-url",
          "cfg-feishu-url",
          "cfg-feishu-secret",
          "cfg-dingtalk-url",
          "cfg-dingtalk-secret",
          "cfg-discord-url",
          "cfg-ntfy-url",
          "cfg-ntfy-token",
          "cfg-webhook-url",
          "cfg-webhook-header-value",
        ].forEach((inId) => {
          ($(inId) as HTMLInputElement).value = "";
          resetSecretVisibility(inId);
        });
        ($("cfg-email-template") as HTMLSelectElement).value =
          res.notify?.emailTemplate || "plain_standard";
        ($("cfg-smtp-host") as HTMLInputElement).value = res.notify?.smtpHost || "";
        ($("cfg-smtp-port") as HTMLSelectElement).value = String(res.notify?.smtpPort || 465);
        ($("cfg-smtp-security") as HTMLSelectElement).value =
          res.notify?.smtpSecurity === "starttls" ? "starttls" : "tls";
        ($("cfg-smtp-user") as HTMLInputElement).value = res.notify?.smtpUser || "";
        ($("cfg-webhook-content-type") as HTMLSelectElement).value =
          res.notify?.customWebhookContentType === "application/x-www-form-urlencoded"
            ? "application/x-www-form-urlencoded"
            : "application/json";
        ($("cfg-webhook-template") as HTMLTextAreaElement).value =
          res.notify?.customWebhookBodyTemplate || DEFAULT_CUSTOM_WEBHOOK_TEMPLATE;
        ($("cfg-webhook-header-name") as HTMLInputElement).value =
          res.notify?.customWebhookHeaderName || "";
        ($("cfg-tg-chat-id") as HTMLInputElement).value = res.notify?.tgChatId || "";
        ($("cfg-tg-api-base") as HTMLInputElement).value = res.notify?.tgApiBase || "";
        ($("cfg-alert-locale") as HTMLSelectElement).value =
          res.notify?.alertLocale === "en" ? "en" : "zh";
        ($("cfg-weekly-digest") as HTMLInputElement).checked = Boolean(
          res.notify?.weeklyDigestEnabled
        );
        ($("cfg-weekly-digest-updates") as HTMLInputElement).checked = Boolean(
          res.notify?.weeklyDigestCheckUpdates
        );
        ($("cfg-res-alerts-enabled") as HTMLInputElement).checked = Boolean(
          res.notify?.resourceAlertsEnabled
        );
        ($("cfg-res-cpu-pct") as HTMLInputElement).value = String(res.notify?.cpuAlertPct ?? 90);
        ($("cfg-res-cpu-min") as HTMLInputElement).value = String(res.notify?.cpuAlertMinutes ?? 5);
        ($("cfg-res-disk-pct") as HTMLInputElement).value = String(res.notify?.diskAlertPct ?? 90);
        ($("cfg-res-inode-pct") as HTMLInputElement).value = String(res.notify?.inodeAlertPct ?? 90);
        ($("cfg-res-swap-pct") as HTMLInputElement).value = String(res.notify?.swapAlertPct ?? 85);
        ($("cfg-res-tcp-inuse") as HTMLInputElement).value = String(
          res.notify?.tcpInuseAlertThreshold ?? 0
        );
        ($("cfg-res-tcp-tw") as HTMLInputElement).value = String(
          res.notify?.tcpTwAlertThreshold ?? 0
        );
        ($("cfg-quiet-enabled") as HTMLInputElement).checked = Boolean(
          res.notify?.quietHoursEnabled
        );
        ($("cfg-quiet-start") as HTMLInputElement).value = res.notify?.quietHoursStart || "01:00";
        ($("cfg-quiet-end") as HTMLInputElement).value = res.notify?.quietHoursEnd || "07:00";
        ($("cfg-quiet-tz") as HTMLSelectElement).value = String(
          typeof res.notify?.quietHoursTzOffsetMin === "number"
            ? res.notify.quietHoursTzOffsetMin
            : 480
        );
        ($("cfg-quiet-allow-critical") as HTMLInputElement).checked =
          res.notify?.quietHoursAllowCritical !== false;
        ($("cfg-custom-report-origin") as HTMLInputElement).value =
          res.notify?.customReportOrigin || "";
        appState.notifyFormDirty = false;
        appState.notifySettingsLoaded = true;
        const simSuffix = isDemoMode()
          ? tr("（演示：仅写入浏览器内存）", " (demo: browser memory only)")
          : "";
        setNotifyMsg(
          anyNewSecret
            ? tr(`✓ 已保存（新凭证已加密并清空输入框）${simSuffix}`, `✓ Saved (new credentials encrypted)${simSuffix}`)
            : tr(`✓ 已保存${simSuffix}`, `✓ Saved${simSuffix}`),
          "ok"
        );
        renderNotifyBindingWarning();
        renderSystemCheatsheet();
        renderEnrollSection();
        void shellHooks.refreshOverview();
      } else {
        setNotifyMsg(`⚠ ${res.error || tr("保存失败", "Failed to save")}`, "error");
      }
    } catch {
      setNotifyMsg(tr("⚠ 保存请求失败，请检查网络连接", "⚠ Save failed; check your network connection"), "error");
    } finally {
      saveBtn.disabled = false;
    }
  });

  $("btn-test-notify").addEventListener("click", async () => {
    const testBtn = $("btn-test-notify") as HTMLButtonElement;
    if (testBtn.disabled) return;
    if (appState.notifyFormDirty) {
      setNotifyMsg(tr("有未保存的更改，请先点击「保存」后再发送测试。", "Save your changes before sending a test."), "warn");
      ($("btn-save-notify") as HTMLButtonElement).focus();
      return;
    }
    testBtn.disabled = true;
    setNotifyMsg(tr("发送中…", "Sending…"), "info");
    try {
      const resp = await fetch("/api/v1/notify/test", { method: "POST" });
      const data = (await resp.json().catch(() => null)) as {
        ok: boolean;
        result?: {
          sent: boolean;
          channel: string;
          error?: string;
          channels?: Array<{ channel: string; sent: boolean; error?: string }>;
        };
      } | null;
      if (!data || !data.result) {
        setNotifyMsg(tr("测试通知响应异常，请重试", "Unexpected response, please retry"), "error");
        return;
      }
      if (data.result.sent && !data.result.error) {
        setNotifyMsg(
          isDemoMode()
            ? tr(`✓ 已模拟通过 [${data.result.channel}] 推送（仅内存模拟，未发送真实请求）`, `✓ Simulated test via [${data.result.channel}] (browser memory only, nothing sent)`)
            : tr(`✓ 已通过 [${data.result.channel}] 发出测试通知`, `✓ Test alert sent via [${data.result.channel}]`),
          "ok"
        );
      } else if (data.result.sent && data.result.error) {
        setNotifyMsg(
          tr(`部分通道已发出 [${data.result.channel}]：${data.result.error}`, `Partially sent [${data.result.channel}]: ${data.result.error}`),
          "warn"
        );
      } else {
        setNotifyMsg(
          tr(`发送失败 (${data.result.channel}): ${data.result.error || "请检查配置"}`, `Failed (${data.result.channel}): ${data.result.error || "Check channel config"}`),
          "error"
        );
      }
    } catch {
      setNotifyMsg(tr("网络异常，发送失败", "Network error"), "error");
    } finally {
      testBtn.disabled = false;
    }
  });

  $("btn-send-digest").addEventListener("click", async () => {
    const digestBtn = $("btn-send-digest") as HTMLButtonElement;
    if (digestBtn.disabled) return;
    if (appState.notifyFormDirty) {
      setNotifyMsg(tr("有未保存的更改，请先点击「保存」后再发送周报。", "Save your changes before sending a digest."), "warn");
      ($("btn-save-notify") as HTMLButtonElement).focus();
      return;
    }
    digestBtn.disabled = true;
    setNotifyMsg(tr("发送中…", "Sending…"), "info");
    try {
      const resp = await fetch("/api/v1/notify/digest", { method: "POST" });
      const data = (await resp.json().catch(() => null)) as {
        ok: boolean;
        error?: string;
        result?: { sent: boolean; channel: string; error?: string; summary: string };
      } | null;
      if (data?.ok && data.result?.sent) {
        setNotifyMsg(
          isDemoMode()
            ? tr(`✓ 已模拟推送周报 [${data.result.channel}]（仅内存模拟，未外发请求）`, `✓ Simulated weekly digest via [${data.result.channel}] (browser memory only)`)
            : tr(`✓ 周报已通过 [${data.result.channel}] 发出`, `✓ Weekly digest sent via [${data.result.channel}]`),
          "ok"
        );
      } else {
        setNotifyMsg(
          tr(`周报未发送：${data?.error || data?.result?.error || "请检查通道配置"}`, `Digest not sent: ${data?.error || data?.result?.error || "Check channel config"}`),
          "warn"
        );
      }
    } catch {
      setNotifyMsg(tr("网络异常，发送失败", "Network error"), "error");
    } finally {
      digestBtn.disabled = false;
    }
  });
}
