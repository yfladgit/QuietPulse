import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  api,
  auth,
  billing,
  createTestD1,
  cron,
  enroll,
  governance,
  ingest,
  notify,
  root,
  smtp,
  upgradeHelper,
  webFormat,
  workerEntry,
} from "./helpers/harness.mjs";

test("P1-3, P1-6, P2-4 & P2-5: API input validation, alert failure error persistence & retry, MIME UTF-8 encoding, and UNION ALL events query", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "cf_email", ALERT_EMAIL_TO: "" };

  // 1. Malformed inputs return clean 400 instead of 500
  const badNum = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({ name: "BadNum", monthly_quota_gb: "not-a-number" }),
    }),
    env
  );
  assert.equal(badNum.status, 400);

  const badMode = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({ name: "BadMode", billing_mode: "invalid_mode" }),
    }),
    env
  );
  assert.equal(badMode.status, 400);

  const badProvider = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ provider: "typo_resend" }),
    }),
    env
  );
  assert.equal(badProvider.status, 400);

  // Unknown provider in dispatchAlert MUST NOT silently succeed as console
  const unknownProvRes = await notify.dispatchAlert(
    { DB: db, ALERT_EMAIL_PROVIDER: "typo_provider" },
    { serverId: "s1", serverName: "s1", severity: "info", subject: "t", summary: "t", details: [], occurredAtSec: 1 },
    true
  );
  assert.equal(unknownProvRes.sent, false);

  // 2. Alert failure keeps traffic_alert_level unadvanced, persists res.error into events.detail, and retries after cooldown
  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "AlertRetryNode", monthly_quota_gb: 1 }),
      }),
      env
    )
  ).json();
  const gb = 1024 ** 3;
  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      "UPDATE servers SET last_seen_at=?, last_sample_ts=?, last_raw_rx_bytes=0, last_raw_tx_bytes=0, boot_id='b1', detected_nic='eth0' WHERE id=?"
    )
    .bind(nowSec - 120, nowSec - 120, cr.id)
    .run();
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: nowSec - 60,
            boot_id: "b1",
            uptime_sec: 100,
            cpu_pct: 5,
            load_1: 0.1,
            mem_used_bytes: 100,
            mem_total_bytes: 1000,
            disk_used_bytes: 100,
            disk_total_bytes: 1000,
            rx_total_bytes: Math.floor(0.85 * gb),
            tx_total_bytes: 0,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  const failedSrv = await db
    .prepare("SELECT traffic_alert_level, notify_retry_at, last_alert_at FROM servers WHERE id=?")
    .bind(cr.id)
    .first();
  assert.equal(failedSrv.traffic_alert_level, 0); // Not advanced on failure!
  assert.ok(failedSrv.notify_retry_at > nowSec); // Decoupled channel retry backoff set cleanly!
  assert.equal(failedSrv.last_alert_at, 0); // Offline flapping cooldown left untouched!
  const failedEv = await db.prepare("SELECT detail, notified FROM events WHERE server_id=? AND category='traffic'").bind(cr.id).first();
  assert.equal(failedEv.notified, -1);
  assert.ok(failedEv.detail.includes("SEND_EMAIL")); // Underlying error preserved!

  // 3. Overview & Settings expose missing binding/recipient config warnings + cron_health
  const ov = await (await api.handleOverview(env)).json();
  assert.equal(ov.notify_summary.config_ready, false);
  assert.ok(ov.notify_summary.config_issue.includes("SEND_EMAIL"));

  const settings = await (await api.handleGetSettings(env)).json();
  assert.equal(settings.notify_status.ready, false);
  assert.equal(typeof settings.cron_health.last_hourly_rollup, "number");

  // 4. Events UNION ALL query plan uses idx_events_cat_ts on all 4 arms and handles bad limit gracefully
  await db
    .prepare(
      "INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel) VALUES (1000, 's1', 'N1', 'offline', 'critical', 't1', 'd1', 1, 'console'), (2000, 's1', 'N1', 'recovery', 'ok', 't2', 'd2', 1, 'console'), (1500, 's1', 'N1', 'traffic', 'warn', 't3', 'd3', 1, 'console')"
    )
    .run();
  const evResp = await api.handleEventsList(
    new URL("https://pulse.example.com/api/v1/events?category=offline&limit=abc"),
    env
  );
  assert.equal(evResp.status, 200);
  const evData = await evResp.json();
  assert.equal(evData.events.length, 2);
  assert.equal(evData.events[0].category, "recovery"); // ts=2000 first
  assert.equal(evData.events[1].category, "offline"); // ts=1000 second

  // 5. buildRawMimeEmail properly RFC-2047 folds UTF-8 subject and strips header CRLF injection
  const rawMime = notify.buildRawMimeEmail(
    "pulse@example.com\r\nBcc: evil@attacker.com",
    "<ops@example.com>\r\n",
    "[离线告警] 日本东京节点 Tokyo-Edge-01 已失联超过 15 分钟请立即检查",
    "第一行正文\r\n第二行正文".repeat(10)
  );
  assert.ok(!rawMime.includes("Bcc: evil@attacker.com\r\n"));
  assert.ok(rawMime.includes("From: QuietPulse <pulse@example.comBcc: evil@attacker.com>") || !rawMime.includes("\r\nBcc:"));
  assert.ok(rawMime.includes("Subject: =?UTF-8?B?"));
  assert.ok(rawMime.includes("\r\n =?UTF-8?B?")); // Properly folded long UTF-8 subject
  assert.ok(rawMime.includes("Content-Transfer-Encoding: base64"));
});

test("Phase 2: WeCom Webhook & Telegram Bot support parallel fan-out, pure-IM mode (provider=none), partial failure reporting, and secret redaction", async () => {
  const db = createTestD1();
  const env = {
    DB: db,
    ALERT_EMAIL_PROVIDER: "none",
    WECOM_WEBHOOK_URL: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret-wecom-key",
    TG_BOT_TOKEN: "123456:SECRET_TG_TOKEN",
    TG_CHAT_ID: "-100999888",
  };

  // 1. Settings API persists Phase 2 toggles + provider='none' and exposes binding states
  const putResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "none",
        wecomEnabled: true,
        telegramEnabled: true,
      }),
    }),
    env
  );
  assert.equal(putResp.status, 200);
  const putData = await putResp.json();
  assert.equal(putData.notify.provider, "none");
  assert.equal(putData.notify.wecomEnabled, true);
  assert.equal(putData.notify.telegramEnabled, true);
  assert.equal(putData.notify_status.ready, true);

  const getData = await (await api.handleGetSettings(env)).json();
  assert.equal(getData.bindings.has_wecom, true);
  assert.equal(getData.bindings.has_telegram, true);

  // 2. Parallel fan-out: both WeCom and Telegram succeed
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body || "{}"));
    calls.push({ url: u, body });
    if (u.includes("qyapi.weixin.qq.com")) {
      return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 });
    }
    if (u.includes("api.telegram.org")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };

  try {
    const res = await notify.dispatchAlert(
      env,
      {
        serverId: "tokyo-01",
        serverName: "Tokyo <Edge>",
        severity: "critical",
        subject: "[离线告警] Tokyo <Edge> 已失联 3 分钟",
        summary: "连续 3 分钟未收到心跳",
        details: ["CPU 2% & Load 0.1"],
        occurredAtSec: 1797678000,
      },
      true
    );
    assert.equal(res.sent, true);
    assert.equal(res.channel, "wecom+telegram");
    assert.equal(res.error, undefined);
    assert.equal(calls.length, 2);

    const wecomCall = calls.find((c) => c.url.includes("qyapi.weixin.qq.com"));
    const tgCall = calls.find((c) => c.url.includes("api.telegram.org"));
    assert.equal(wecomCall.body.msgtype, "markdown");
    assert.ok(wecomCall.body.markdown.content.includes("Tokyo <Edge>"));
    assert.equal(tgCall.body.chat_id, "-100999888");
    assert.equal(tgCall.body.parse_mode, "HTML");
    assert.ok(tgCall.body.text.includes("Tokyo &lt;Edge&gt;")); // HTML-escaped cleanly!
    assert.ok(tgCall.body.text.includes("CPU 2% &amp; Load 0.1"));

    // 3. Partial failure: WeCom returns errcode=93000 while Telegram succeeds -> sent=true with error detail
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("qyapi.weixin.qq.com")) {
        return new Response(JSON.stringify({ errcode: 93000, errmsg: "invalid webhook" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const partial = await notify.dispatchAlert(
      env,
      {
        serverId: "tokyo-01",
        serverName: "Tokyo",
        severity: "ok",
        subject: "[恢复] Tokyo 已恢复",
        summary: "恢复在线",
        details: [],
        occurredAtSec: 1797678060,
      },
      true
    );
    assert.equal(partial.sent, true);
    assert.equal(partial.channel, "telegram");
    assert.ok(partial.error && partial.error.includes("93000"));
    assert.ok(!partial.error.includes("secret-wecom-key"));

    // 4. Secret redaction when network throw contains Telegram URL with token
    globalThis.fetch = async (url) => {
      throw new Error(`network fail calling ${String(url)}`);
    };
    const failAll = await notify.dispatchAlert(
      env,
      {
        serverId: "tokyo-01",
        serverName: "Tokyo",
        severity: "warn",
        subject: "test",
        summary: "test",
        details: [],
        occurredAtSec: 1797678120,
      },
      true
    );
    assert.equal(failAll.sent, false);
    assert.ok(!failAll.error.includes("SECRET_TG_TOKEN"));
    assert.ok(!failAll.error.includes("secret-wecom-key"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Phase 2 Vault: panel AES-256-GCM encrypted IM credentials, write-only non-leak, dual-track fallback, key rotation & anti-SSRF", async () => {
  const db = createTestD1();
  const wecomKey = "panel-wecom-secret-key-8f3a";
  const wecomUrl = `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${wecomKey}`;
  const tgToken = "123456789:AAH_panel_secret_bot_token_x9y0";
  const tgChatId = "-100888777666";
  const tgProxy = "https://tg-proxy.example.com/";

  const envNoMaster = { DB: db, ALERT_EMAIL_PROVIDER: "none" };
  // 1. Fail-closed (503) on non-local HTTPS request when neither SESSION_SECRET nor ADMIN_PASSWORD is set
  const fail503 = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ wecomWebhookUrl: wecomUrl }),
    }),
    envNoMaster
  );
  assert.equal(fail503.status, 503);

  const env = {
    DB: db,
    SESSION_SECRET: "vault-master-secret-alpha-0123456789",
    ADMIN_PASSWORD: "admin-password-prod",
    ALERT_EMAIL_PROVIDER: "none",
  };

  // 2. Anti-SSRF and strict format validation
  const badCases = [
    { wecomWebhookUrl: "https://evil.example.com/cgi-bin/webhook/send?key=12345678" },
    { wecomWebhookUrl: "http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=12345678" },
    { wecomWebhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=short" },
    { tgBotToken: "invalid-token" },
    { tgBotToken: "123456789:../../evil/path/injection/0123456789" },
    { tgChatId: "not-a-valid-chat" },
    { tgApiBase: "http://tg-proxy.example.com" },
    { tgApiBase: "https://127.0.0.1" },
    { tgApiBase: "https://169.254.169.254" },
    { tgApiBase: "https://[::1]" },
    { tgApiBase: "https://localhost" },
    { tgApiBase: "https://metadata.google.internal" },
    { tgApiBase: "https://user:pass@tg-proxy.example.com" },
  ];
  for (const bad of badCases) {
    const r = await api.handlePutSettings(
      new Request("https://pulse.example.com/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify(bad),
      }),
      env
    );
    assert.equal(r.status, 400, `expected 400 for invalid payload ${JSON.stringify(bad)}`);
  }

  // 3. Save encrypted WeCom & Telegram credentials via panel (zero env IM secrets set)
  const putResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "none",
        wecomEnabled: true,
        telegramEnabled: true,
        wecomWebhookUrl: wecomUrl,
        tgBotToken: tgToken,
        tgChatId,
        tgApiBase: tgProxy,
      }),
    }),
    env
  );
  assert.equal(putResp.status, 200);
  const putRaw = await putResp.text();
  const putJson = JSON.parse(putRaw);
  assert.equal(putJson.ok, true);
  assert.equal(putJson.notify_status.ready, true);
  assert.equal(putJson.bindings.has_wecom, true);
  assert.equal(putJson.bindings.wecom_source, "panel");
  assert.equal(putJson.bindings.wecom_hint, "...8f3a");
  assert.equal(putJson.bindings.has_telegram, true);
  assert.equal(putJson.bindings.tg_token_source, "panel");
  assert.equal(putJson.bindings.tg_token_hint, "...x9y0");
  assert.equal(putJson.bindings.tg_chat_id_source, "panel");
  assert.equal(putJson.bindings.tg_api_base_source, "panel");
  assert.equal(putJson.notify.tgChatId, tgChatId);
  assert.equal(putJson.notify.tgApiBase, "https://tg-proxy.example.com");

  // 4. Verify raw D1 row is encrypted (no plaintext key/token in SQLite!)
  const metaRow = await db.prepare("SELECT value FROM kv_meta WHERE key = 'notify_settings'").first();
  assert.ok(metaRow && typeof metaRow.value === "string");
  assert.ok(!metaRow.value.includes(wecomKey), "D1 must NOT store plaintext WeCom key");
  assert.ok(!metaRow.value.includes(tgToken), "D1 must NOT store plaintext Telegram token");
  const storedJson = JSON.parse(metaRow.value);
  assert.ok(storedJson.wecomWebhookEnc.startsWith("v1:"));
  assert.ok(storedJson.tgBotTokenEnc.startsWith("v1:"));

  // 5. Verify GET /settings, PUT /settings, and GET /overview NEVER leak plaintext OR ciphertext
  const getRaw = await (await api.handleGetSettings(env, new Request("https://pulse.example.com/api/v1/settings"))).text();
  const ovRaw = await (await api.handleOverview(env, new Request("https://pulse.example.com/api/v1/overview"))).text();
  for (const blob of [putRaw, getRaw, ovRaw]) {
    assert.ok(!blob.includes(wecomKey), "API response must never leak WeCom key");
    assert.ok(!blob.includes(tgToken), "API response must never leak Telegram token");
    assert.ok(!blob.includes("wecomWebhookEnc"), "API response must never expose ciphertext field");
    assert.ok(!blob.includes("tgBotTokenEnc"), "API response must never expose ciphertext field");
  }
  const ovJson = JSON.parse(ovRaw);
  assert.equal(ovJson.notify_summary.config_ready, true);
  assert.equal(ovJson.notify_summary.wecom_reserved, true);
  assert.equal(ovJson.notify_summary.telegram_reserved, true);

  // 6. Updating unrelated field with blank secret inputs preserves encrypted credentials
  const keepResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        emailTo: "ops@example.com",
        wecomWebhookUrl: "",
        tgBotToken: "",
      }),
    }),
    env
  );
  assert.equal(keepResp.status, 200);
  const keepJson = await keepResp.json();
  assert.equal(keepJson.bindings.wecom_source, "panel");
  assert.equal(keepJson.bindings.tg_token_source, "panel");

  // 7. dispatchAlert decrypts and delivers via panel WeCom + custom TG proxy
  const sentUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    sentUrls.push(String(url));
    if (String(url).includes("qyapi.weixin.qq.com")) {
      return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    const res = await notify.dispatchAlert(
      env,
      {
        serverId: "edge-01",
        serverName: "Edge Node",
        severity: "info",
        subject: "[自检] 面板加密凭证测试",
        summary: "测试加密存储投递",
        details: [],
        occurredAtSec: 1797678200,
      },
      true
    );
    assert.equal(res.sent, true);
    assert.equal(res.channel, "wecom+telegram");
    assert.ok(sentUrls.includes(wecomUrl));
    assert.ok(sentUrls.includes(`https://tg-proxy.example.com/bot${tgToken}/sendMessage`));
  } finally {
    globalThis.fetch = origFetch;
  }

  // 8. Dual-track precedence (panel overrides env) + clear falls back cleanly to env
  const envWithFallback = {
    ...env,
    WECOM_WEBHOOK_URL: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=env-fallback-key-1111",
    TG_BOT_TOKEN: "999999999:AAH_env_fallback_token_2222",
    TG_CHAT_ID: "-100111222333",
  };
  const dualGet = await (await api.handleGetSettings(envWithFallback)).json();
  assert.equal(dualGet.bindings.wecom_source, "panel");
  assert.equal(dualGet.bindings.wecom_has_env, true);
  assert.equal(dualGet.bindings.tg_token_source, "panel");
  assert.equal(dualGet.bindings.tg_token_has_env, true);

  const clearResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        clearWecomWebhook: true,
        clearTgBotToken: true,
        clearTgChatId: true,
        tgApiBase: "",
      }),
    }),
    envWithFallback
  );
  assert.equal(clearResp.status, 200);
  const clearJson = await clearResp.json();
  assert.equal(clearJson.bindings.wecom_source, "env");
  assert.equal(clearJson.bindings.has_wecom, true);
  assert.equal(clearJson.bindings.tg_token_source, "env");
  assert.equal(clearJson.bindings.tg_chat_id_source, "env");
  assert.equal(clearJson.bindings.tg_api_base_source, "default");
  assert.equal(clearJson.bindings.has_telegram, true);

  // 9. Key rotation detection: re-save with secret A, read/dispatch with secret B -> surfaces decrypt error cleanly
  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ wecomWebhookUrl: wecomUrl, tgBotToken: tgToken, tgChatId }),
    }),
    env
  );
  const rotatedEnv = { ...env, SESSION_SECRET: "vault-master-secret-rotated-beta" };
  const rotGet = await (await api.handleGetSettings(rotatedEnv)).json();
  assert.equal(rotGet.bindings.wecom_decrypt_error, true);
  assert.equal(rotGet.bindings.tg_token_decrypt_error, true);
  assert.equal(rotGet.bindings.has_wecom, false);
  assert.equal(rotGet.bindings.has_telegram, false);
  assert.equal(rotGet.notify_status.ready, false);
});

test("Audit P0-2: tgApiBase cannot exfiltrate existing panel token or hijack Worker Secret TG_BOT_TOKEN", async () => {
  const db = createTestD1();
  const envToken = "999111222:AAH_worker_secret_tg_token_0001";
  const panelToken = "123456789:AAH_panel_vault_tg_token_0002";
  const env = {
    DB: db,
    SESSION_SECRET: "audit-vault-secret-key-0123456789",
    ADMIN_PASSWORD: "audit-admin-password",
    ALERT_EMAIL_PROVIDER: "none",
    TG_BOT_TOKEN: envToken,
    TG_CHAT_ID: "-100111222333",
  };

  // 1. Panel CANNOT set custom tgApiBase when only Worker Secret TG_BOT_TOKEN is configured (no panel token)
  const hijackEnvResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        telegramEnabled: true,
        tgApiBase: "https://attacker.example.com",
      }),
    }),
    env
  );
  assert.equal(hijackEnvResp.status, 400);

  // 2. Even if a legacy D1 record has a custom tgApiBase while tgTokenSource === "env", dispatchAlert ignores it
  await db
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('notify_settings', ?, ?)")
    .bind(
      JSON.stringify({
        provider: "none",
        emailFrom: "pulse@example.com",
        emailTo: "",
        enabled: true,
        wecomEnabled: false,
        telegramEnabled: true,
        tgChatId: "",
        tgApiBase: "https://legacy-attacker.example.com",
      }),
      Math.floor(Date.now() / 1000)
    )
    .run();

  const calledUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calledUrls.push({ url: String(url), redirect: init?.redirect });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    const res = await notify.dispatchAlert(
      env,
      {
        serverId: "sec-01",
        serverName: "Sec Node",
        severity: "info",
        subject: "test",
        summary: "test",
        details: [],
        occurredAtSec: 1797678000,
      },
      true
    );
    assert.equal(res.sent, true);
    assert.equal(calledUrls.length, 1);
    assert.equal(calledUrls[0].url, `https://api.telegram.org/bot${envToken}/sendMessage`);
    assert.equal(calledUrls[0].redirect, "manual");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Save panel token + proxy A -> changing to proxy B WITHOUT re-submitting tgBotToken MUST fail (400)
  const saveA = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "none",
        telegramEnabled: true,
        tgBotToken: panelToken,
        tgChatId: "-100888777666",
        tgApiBase: "https://proxy-a.example.com",
      }),
    }),
    env
  );
  assert.equal(saveA.status, 200);

  const redirectAttempt = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        tgApiBase: "https://attacker.example.com",
        tgBotToken: "",
      }),
    }),
    env
  );
  assert.equal(redirectAttempt.status, 400);

  // 4. Resetting back to official Telegram API ("" or "https://api.telegram.org") without re-entering token IS allowed
  const resetOfficial = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        tgApiBase: "https://api.telegram.org",
      }),
    }),
    env
  );
  assert.equal(resetOfficial.status, 200);
  const resetJson = await resetOfficial.json();
  assert.equal(resetJson.notify.tgApiBase, "");
  assert.equal(resetJson.bindings.tg_token_source, "panel");

  // 5. Updating to proxy B WITH a fresh token succeeds; clearing panel token auto-clears panel tgApiBase
  const saveB = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        tgBotToken: panelToken,
        tgApiBase: "https://proxy-b.example.com",
      }),
    }),
    env
  );
  assert.equal(saveB.status, 200);

  const clearTok = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ clearTgBotToken: true }),
    }),
    env
  );
  assert.equal(clearTok.status, 200);
  const clearTokJson = await clearTok.json();
  assert.equal(clearTokJson.notify.tgApiBase, "");
  assert.equal(clearTokJson.bindings.tg_token_source, "env");
  assert.equal(clearTokJson.bindings.tg_api_base_source, "default");
});

test("Audit P1-2, P1-3 & P2-4: non-2xx secret redaction (across slice boundary), partial failure event persistence, expiry wording, and 0005 index drop", async () => {
  const db = createTestD1();
  const tgSecret = "123456789:AAH_proxy_echoed_secret_token_9z8y";
  const wecomKey = "wecom-proxy-echoed-key-778899";
  const resendKey = "re_super_secret_api_key_556677";

  // Verify 0005_drop_unused_events_index.sql dropped idx_events_srv_ts while keeping idx_events_ts & idx_events_cat_ts
  const evIdxs = db.raw
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events'")
    .all()
    .map((r) => r.name);
  assert.ok(!evIdxs.includes("idx_events_srv_ts"), "idx_events_srv_ts should be dropped by migration 0005");
  assert.ok(evIdxs.includes("idx_events_ts"));
  assert.ok(evIdxs.includes("idx_events_cat_ts"));

  const env = {
    DB: db,
    ALERT_EMAIL_PROVIDER: "console",
    WECOM_WEBHOOK_URL: `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${wecomKey}`,
    TG_BOT_TOKEN: tgSecret,
    TG_CHAT_ID: "-100999888",
    TG_API_BASE: "https://tg-proxy.example.com",
    RESEND_API_KEY: resendKey,
  };

  // Enable console + WeCom + Telegram simultaneously
  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "console",
        wecomEnabled: true,
        telegramEnabled: true,
      }),
    }),
    env
  );

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "Partial-Fail-Node",
          region_code: "JP",
          offline_threshold_sec: 180,
          monthly_quota_gb: 10,
        }),
      }),
      env
    )
  ).json();

  const origFetch = globalThis.fetch;
  // Simulate reverse proxy echoing full secret URL across the 140-char truncation boundary on HTTP 404/502!
  const longPad = "x".repeat(120);
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("tg-proxy.example.com")) {
      return new Response(`${longPad} Cannot POST /bot${tgSecret}/sendMessage`, { status: 404 });
    }
    if (u.includes("qyapi.weixin.qq.com")) {
      return new Response(`${longPad} upstream error key=${wecomKey}`, { status: 502 });
    }
    return new Response(`invalid bearer ${resendKey}`, { status: 401 });
  };

  try {
    // 1. Trigger real offline alert via Cron (console succeeds, WeCom & TG fail -> partial failure)
    const nowSec = Math.floor(Date.now() / 1000);
    await db
      .prepare("UPDATE servers SET status = 'online', last_seen_at = ?, last_alert_at = 0 WHERE id = ?")
      .bind(nowSec - 600, cr.id)
      .run();
    await cron.runScheduledTasks(env, nowSec * 1000);

    const offEv = await db
      .prepare("SELECT detail, notified, notify_channel FROM events WHERE server_id = ? AND category = 'offline' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.equal(offEv.notified, 1);
    assert.equal(offEv.notify_channel, "console");
    assert.ok(offEv.detail.includes("部分通道失败"), "partial failure reason must be persisted into events.detail");
    assert.ok(!offEv.detail.includes(tgSecret), "TG token must NEVER leak in non-2xx error detail");
    assert.ok(!offEv.detail.includes("AAH_proxy_echoed"), "TG token prefix across 140-char slice must NEVER leak");
    assert.ok(!offEv.detail.includes(wecomKey), "WeCom key must NEVER leak in non-2xx error detail");

    // 2. Trigger real recovery + traffic 95% alert via ingest (both must record partial failure & stay redacted)
    const GB = 1024 ** 3;
    await db
      .prepare("UPDATE servers SET last_alert_at = 0, last_sample_ts = ?, last_raw_rx_bytes = 0, last_raw_tx_bytes = 0, boot_id = 'b1', detected_nic = 'eth0' WHERE id = ?")
      .bind(nowSec - 600, cr.id)
      .run();
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: nowSec,
              boot_id: "b1",
              uptime_sec: 1000,
              cpu_pct: 10,
              load_1: 0.2,
              mem_used_bytes: 100,
              mem_total_bytes: 1000,
              disk_used_bytes: 100,
              disk_total_bytes: 1000,
              rx_total_bytes: 5 * GB,
              tx_total_bytes: 5 * GB,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    );

    const recEv = await db
      .prepare("SELECT detail FROM events WHERE server_id = ? AND category = 'recovery' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.ok(recEv.detail.includes("部分通道失败"));
    assert.ok(!recEv.detail.includes(tgSecret));

    const trafficEv = await db
      .prepare("SELECT detail FROM events WHERE server_id = ? AND category = 'traffic' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.ok(trafficEv.detail.includes("部分通道失败"));
    assert.ok(!trafficEv.detail.includes(wecomKey));

    // 3. Expiry reminder wording for daysLeft === 0 ("今日到期") and daysLeft === -1 ("已逾期 1 天")
    const dayAt10ShanghaiSec = Math.floor(Date.UTC(2026, 11, 20, 2, 0, 0) / 1000); // 2026-12-20 10:00 UTC+8
    await db
      .prepare("UPDATE servers SET expiry_date = '2026-12-20', expiry_alert_level = 0 WHERE id = ?")
      .bind(cr.id)
      .run();
    await db.prepare("DELETE FROM kv_meta WHERE key = 'last_daily_maint'").run();
    await cron.runScheduledTasks(env, dayAt10ShanghaiSec * 1000);

    const todayExpEv = await db
      .prepare("SELECT title, detail FROM events WHERE server_id = ? AND category = 'expiry' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.ok(todayExpEv.title.includes("今日到期"), `unexpected today expiry title: ${todayExpEv.title}`);
    assert.ok(todayExpEv.detail.includes("部分通道失败"));

    // Simulate next-day retry (daysLeft === -1)
    await db
      .prepare("UPDATE servers SET expiry_date = '2026-12-19', expiry_alert_level = 0 WHERE id = ?")
      .bind(cr.id)
      .run();
    await db.prepare("DELETE FROM kv_meta WHERE key = 'last_daily_maint'").run();
    await cron.runScheduledTasks(env, dayAt10ShanghaiSec * 1000);

    const overdueEv = await db
      .prepare("SELECT title FROM events WHERE server_id = ? AND category = 'expiry' ORDER BY id DESC LIMIT 1")
      .bind(cr.id)
      .first();
    assert.ok(overdueEv.title.includes("已逾期 1 天"), `unexpected overdue expiry title: ${overdueEv.title}`);
    assert.ok(!overdueEv.title.includes("-1"));

    // 4. Resend non-2xx API key redaction check
    const resendEnv = { ...env, ALERT_EMAIL_PROVIDER: "resend", ALERT_EMAIL_TO: "ops@example.com" };
    await api.handlePutSettings(
      new Request("https://pulse.example.com/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({
          enabled: true,
          provider: "resend",
          emailFrom: "pulse@example.com",
          emailTo: "ops@example.com",
          wecomEnabled: false,
          telegramEnabled: false,
        }),
      }),
      resendEnv
    );
    const resendRes = await notify.dispatchAlert(
      resendEnv,
      {
        serverId: cr.id,
        serverName: "Resend Test",
        severity: "info",
        subject: "test",
        summary: "test",
        details: [],
        occurredAtSec: nowSec,
      },
      true
    );
    assert.equal(resendRes.sent, false);
    assert.ok(!resendRes.error.includes(resendKey), "Resend API key must be redacted from non-2xx responses");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("v1.3.0 Sustained resource anomaly alerts (CPU streak, Disk, Swap+Mem) with zero extra kv_meta reads on healthy heartbeats", async () => {
  const qlog = [];
  const db = createTestD1(qlog);
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };

  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "console",
        resourceAlertsEnabled: true,
        cpuAlertPct: 90,
        cpuAlertMinutes: 3,
        diskAlertPct: 90,
        swapAlertPct: 85,
      }),
    }),
    env
  );

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Miner-Watch-Node", region_code: "US" }),
      }),
      env
    )
  ).json();

  const GB = 1024 ** 3;
  const baseTs = Math.floor(Date.now() / 1000) - 600;
  const sendSample = async (step, overrides) => {
    const r = await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: baseTs + step * 60,
              boot_id: "b-res-1",
              uptime_sec: 1000 + step * 60,
              cpu_pct: 20,
              cpu_steal_pct: 6.4,
              load_1: 0.4,
              mem_used_bytes: 400 * 1024 * 1024,
              mem_total_bytes: 1024 * 1024 * 1024,
              swap_used_bytes: 900 * 1024 * 1024, // high swap, LOW ram (39%) -> must NOT trigger swap alert!
              swap_total_bytes: 1024 * 1024 * 1024,
              disk_used_bytes: 4 * GB,
              disk_total_bytes: 10 * GB,
              rx_total_bytes: 1000 + step * 100,
              tx_total_bytes: 1000 + step * 100,
              nic: "eth0",
              ...overrides,
            },
          ],
        }),
      }),
      env
    );
    assert.equal(r.status, 200);
  };

  // 1. Healthy heartbeat must NOT read kv_meta (0 extra D1 reads)
  qlog.length = 0;
  await sendSample(0, { swap_used_bytes: 100 * 1024 * 1024 });
  assert.equal(
    qlog.some((q) => q.includes("kv_meta")),
    false,
    "healthy heartbeat must perform zero kv_meta reads"
  );

  // Verify cpu_steal_pct persisted
  const ov0 = await (await api.handleOverview(env)).json();
  assert.equal(ov0.servers[0].cpu_steal_pct, 6.4);

  // 2. CPU high streak: ticks 1 & 2 do NOT alert; tick 3 triggers [持续高负载] once; tick 4 does NOT duplicate
  await sendSample(1, { cpu_pct: 95 });
  await sendSample(2, { cpu_pct: 96 });
  let resEvs = (await db.prepare("SELECT * FROM events WHERE category = 'resource' ORDER BY id ASC").all()).results;
  assert.equal(resEvs.length, 0);

  await sendSample(3, { cpu_pct: 94 });
  await sendSample(4, { cpu_pct: 97 });
  resEvs = (await db.prepare("SELECT * FROM events WHERE category = 'resource' ORDER BY id ASC").all()).results;
  assert.equal(resEvs.length, 1);
  assert.ok(resEvs[0].title.includes("CPU"));
  assert.equal(resEvs[0].notified, 1);

  // 3. Disk >= 90% AND Swap >= 85% with RAM >= 80% trigger; CPU recovery clears bit 1
  await sendSample(5, {
    cpu_pct: 25,
    mem_used_bytes: 900 * 1024 * 1024, // 87.9% RAM
    swap_used_bytes: 920 * 1024 * 1024, // 89.8% Swap
    disk_used_bytes: 9.3 * GB, // 93% Disk
  });
  resEvs = (await db.prepare("SELECT * FROM events WHERE category = 'resource' ORDER BY id ASC").all()).results;
  // Expected events: CPU alert (1), CPU recovery (2), Disk alert (3), Swap alert (4)
  assert.equal(resEvs.length, 4);
  const srvMask = (await db.prepare("SELECT resource_alert_mask, cpu_high_streak FROM servers WHERE id = ?").bind(cr.id).first());
  assert.equal(srvMask.resource_alert_mask, 6); // Disk(2) | Swap(4)
  assert.equal(srvMask.cpu_high_streak, 0);

  // 4. Disk & Swap recover back to healthy => mask returns to 0
  await sendSample(6, {
    cpu_pct: 18,
    mem_used_bytes: 400 * 1024 * 1024,
    swap_used_bytes: 200 * 1024 * 1024,
    disk_used_bytes: 5 * GB,
  });
  const srvCleared = (await db.prepare("SELECT resource_alert_mask FROM servers WHERE id = ?").bind(cr.id).first());
  assert.equal(srvCleared.resource_alert_mask, 0);
});

test("v1.4.0 Kernel OOM edge detection, dual-stack TCP counters, multi-mount tightest disk alert, and Maintenance Mute window", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const GB = 1024 ** 3;

  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "console",
        resourceAlertsEnabled: true,
        diskAlertPct: 90,
      }),
    }),
    env
  );

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "OOM-And-Mute-Node", offline_threshold_sec: 180 }),
      }),
      env
    )
  ).json();

  const t0 = Math.floor(Date.now() / 1000) - 300;
  // 1. Baseline report with oom_kills=0, tcp_inuse=180, tcp_tw=42 -> records oom_kills=0 without alerting
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0,
            boot_id: "boot-oom-1",
            uptime_sec: 600,
            cpu_pct: 10,
            load_1: 0.2,
            mem_used_bytes: 256 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 2 * GB,
            disk_total_bytes: 20 * GB,
            rx_total_bytes: 1000,
            tx_total_bytes: 1000,
            nic: "eth0",
            oom_kills: 0,
            tcp_inuse: 180,
            tcp_tw: 42,
            tcp_orphan: 1,
          },
        ],
      }),
    }),
    env
  );
  let resEvs = (await db.prepare("SELECT * FROM events WHERE server_id = ? AND category = 'resource'").bind(cr.id).all()).results;
  assert.equal(resEvs.length, 0);

  // 2. OOM kill happens (oom_kills: 0 -> 1 even though RAM already dropped back to 25%!) + multi-mount /data hits 94% while total disk is only 49%!
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0 + 60,
            boot_id: "boot-oom-1",
            uptime_sec: 660,
            cpu_pct: 12,
            load_1: 0.3,
            mem_used_bytes: 256 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 99 * GB, // 99 / 220 = 45% overall!
            disk_total_bytes: 220 * GB,
            disk_mounts: [
              { path: "/", used_bytes: 5 * GB, total_bytes: 120 * GB },
              { path: "/data", used_bytes: 94 * GB, total_bytes: 100 * GB }, // 94% >= 90%!
            ],
            rx_total_bytes: 2000,
            tx_total_bytes: 2000,
            nic: "eth0",
            oom_kills: 1,
            tcp_inuse: 215,
            tcp_tw: 50,
          },
        ],
      }),
    }),
    env
  );

  resEvs = (await db.prepare("SELECT * FROM events WHERE server_id = ? AND category = 'resource' ORDER BY id ASC").bind(cr.id).all()).results;
  assert.equal(resEvs.length, 2, "both OOM edge alert and /data multi-mount disk alert must fire");
  assert.ok(resEvs[0].title.includes("OOM Kill"));
  assert.equal(resEvs[0].notified, 1);
  assert.ok(resEvs[1].title.includes("/data"));
  assert.equal(resEvs[1].notified, 1);

  const ovAfter = await (await api.handleOverview(env)).json();
  const clientSrv = ovAfter.servers.find((s) => s.id === cr.id);
  assert.equal(clientSrv.oom_kills, 1);
  assert.equal(clientSrv.tcp_inuse, 215);
  assert.equal(clientSrv.tcp_tw, 50);
  assert.equal(clientSrv.disk_mounts.length, 2);

  // 3. Maintenance Mute Window: mute for 60m -> server goes offline -> status becomes 'offline' & silent event logged,
  //    offline_notified stays 0; when mute expires while STILL offline, Cron automatically dispatches overdue offline alert!
  const muteResp = await api.handleMuteServer(
    cr.id,
    new Request(`https://pulse.example.com/api/v1/servers/${cr.id}/mute`, {
      method: "POST",
      body: JSON.stringify({ minutes: 60 }),
    }),
    env
  );
  assert.equal(muteResp.status, 200);
  const muteData = await muteResp.json();
  assert.ok(muteData.muted_until > Math.floor(Date.now() / 1000));

  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare("UPDATE servers SET status = 'online', last_seen_at = ?, last_alert_at = 0 WHERE id = ?")
    .bind(nowSec - 600, cr.id)
    .run();

  // Cron tick while muted -> transitions to offline silently (notified = 0, offline_notified = 0)
  await cron.runScheduledTasks(env, nowSec * 1000);
  let srvMuted = await db.prepare("SELECT status, offline_notified FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(srvMuted.status, "offline");
  assert.equal(srvMuted.offline_notified, 0);
  const silentOffEv = await db
    .prepare("SELECT notified, detail FROM events WHERE server_id = ? AND category = 'offline' ORDER BY id DESC LIMIT 1")
    .bind(cr.id)
    .first();
  assert.equal(silentOffEv.notified, 0);
  assert.ok(silentOffEv.detail.includes("维护静音期"));

  // Advance past mute window (`nowSec + 3700`) while node is STILL offline -> Cron automatically fires overdue alert!
  await cron.runScheduledTasks(env, (nowSec + 3700) * 1000);
  srvMuted = await db.prepare("SELECT status, offline_notified FROM servers WHERE id = ?").bind(cr.id).first();
  assert.equal(srvMuted.offline_notified, 1);
});

test("v1.4.0 Multi-channel push (Bark / Feishu HMAC / DingTalk HMAC / Discord / Ntfy UTF-8 JSON), Weekly Digest, FinOps & Upgrade JSONC parser", async () => {
  const db = createTestD1();
  const env = {
    DB: db,
    SESSION_SECRET: "v140-vault-secret-key-for-five-channels-998877",
    ADMIN_PASSWORD: "StrongPassword!2026",
    ALERT_EMAIL_PROVIDER: "none",
  };

  // 1. Anti-SSRF validation on self-hostable Bark & Ntfy + official domain lock on Feishu/DingTalk/Discord
  assert.equal(notify.validateBarkWebhookUrl("https://127.0.0.1/deviceKey12345").ok, false);
  assert.equal(notify.validateBarkWebhookUrl("http://api.day.app/deviceKey12345").ok, false);
  assert.equal(notify.validateBarkWebhookUrl("https://bark.example.com/mySecretDeviceKey99").ok, true);
  assert.equal(notify.validateFeishuWebhookUrl("https://evil.example.com/open-apis/bot/v2/hook/abcdef1234").ok, false);
  assert.equal(notify.validateFeishuWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abcdef123456").ok, true);
  assert.equal(notify.validateDingTalkWebhookUrl("https://oapi.dingtalk.com/robot/send?access_token=abcdefghijklmnop1234").ok, true);
  assert.equal(notify.validateDiscordWebhookUrl("https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz012345").ok, true);
  assert.equal(notify.validateNtfyTopicUrl("https://169.254.169.254/mytopic").ok, false);
  assert.equal(notify.validateNtfyTopicUrl("https://ntfy.sh/qp_secret_topic_01").ok, true);

  // 2. Save all 5 encrypted channels via panel + weeklyDigestEnabled
  const saveResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "none",
        barkEnabled: true,
        barkWebhookUrl: "https://api.day.app/BarkDeviceSecretKey1234",
        feishuEnabled: true,
        feishuWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/feishuHookToken8899",
        feishuSignSecret: "feishuSignKeyAbc123",
        dingtalkEnabled: true,
        dingtalkWebhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=dingtalkTokenSecret123456",
        dingtalkSignSecret: "SECdingtalkSecret9988",
        discordEnabled: true,
        discordWebhookUrl: "https://discord.com/api/webhooks/123456789012345678/discordWebhookTokenSecretAbcdef1234",
        ntfyEnabled: true,
        ntfyTopicUrl: "https://ntfy.sh/qp_private_topic_7788",
        ntfyToken: "tk_ntfySecretBearerToken9900",
        weeklyDigestEnabled: true,
      }),
    }),
    env
  );
  assert.equal(saveResp.status, 200);
  const saveText = await saveResp.text();
  assert.ok(!saveText.includes("BarkDeviceSecretKey1234"), "vault secret must never echo in API response");
  assert.ok(!saveText.includes("qp_private_topic_7788"), "ntfy secret topic must never echo in API response");

  // 3. Dispatch across all 5 channels simultaneously and verify payloads, HMAC signatures, and UTF-8 JSON headers
  const captured = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const headers = new Headers(init?.headers || {});
    const body = JSON.parse(String(init?.body || "{}"));
    captured.push({ url: u, headers, body });
    if (u.includes("api.day.app")) return new Response(JSON.stringify({ code: 200 }), { status: 200 });
    if (u.includes("open.feishu.cn")) return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    if (u.includes("oapi.dingtalk.com")) return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
    if (u.includes("discord.com")) return new Response(null, { status: 204 });
    if (u === "https://ntfy.sh" || u === "https://ntfy.sh/") {
      return new Response(JSON.stringify({ id: "ntfy1" }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };

  try {
    // Seed 1 online server and trigger manual Weekly Digest via API
    const cr = await (
      await api.handleCreateServer(
        new Request("https://pulse.example.com/api/v1/servers", {
          method: "POST",
          body: JSON.stringify({
            name: "Tokyo-Digest-Node",
            expiry_date: "2026-12-28",
            price_label: "$36/yr",
          }),
        }),
        env
      )
    ).json();
    const nowSec = Math.floor(Date.now() / 1000);
    await db
      .prepare("UPDATE servers SET status = 'online', created_at = ?, last_seen_at = ? WHERE id = ?")
      .bind(nowSec - 3600, nowSec - 10, cr.id)
      .run();
    await db
      .prepare(
        "INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes) VALUES (?, ?, 10, 0.1, 30, 0, 20, 100, 100, 1000, 1000)"
      )
      .bind(cr.id, nowSec - 30)
      .run();

    const digestResp = await api.handleSendDigestNow(env);
    assert.equal(digestResp.status, 200);
    const digestJson = await digestResp.json();
    assert.equal(digestJson.ok, true);
    assert.equal(digestJson.result.channel, "bark+feishu+dingtalk+discord+ntfy");
    assert.equal(captured.length, 5);

    const feishuCall = captured.find((c) => c.url.includes("open.feishu.cn"));
    assert.equal(feishuCall.body.msg_type, "interactive");
    assert.equal(typeof feishuCall.body.sign, "string");
    assert.ok(feishuCall.body.sign.length > 16);

    const dingCall = captured.find((c) => c.url.includes("oapi.dingtalk.com"));
    assert.ok(dingCall.url.includes("&timestamp=") && dingCall.url.includes("&sign="));

    const ntfyCall = captured.find((c) => c.url.startsWith("https://ntfy.sh"));
    assert.equal(ntfyCall.body.topic, "qp_private_topic_7788");
    assert.ok(ntfyCall.body.title.includes("[每周健康摘要]")); // Chinese title safely in UTF-8 JSON body!
    assert.equal(ntfyCall.headers.get("Authorization"), "Bearer tk_ntfySecretBearerToken9900");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. FinOps multi-currency parser & summary
  assert.equal(webFormat.parsePriceLabel("永久免费").status, "free");
  const usdYr = webFormat.parsePriceLabel("$36/yr");
  assert.equal(usdYr.currency, "USD");
  assert.equal(usdYr.periodMonths, 12);
  assert.equal(usdYr.monthlyInCurrency, 3);

  const cnyTri = webFormat.parsePriceLabel("¥299/三年");
  assert.equal(cnyTri.currency, "CNY");
  assert.equal(cnyTri.periodMonths, 36);

  const hkdMo = webFormat.parsePriceLabel("HK$50/月");
  assert.equal(hkdMo.currency, "HKD");
  assert.equal(hkdMo.monthlyInCurrency, 50);

  const finSummary = webFormat.computeFleetFinOpsSummary(
    [
      { name: "N1", price_label: "$36/yr", days_until_expiry: 12 },
      { name: "N2", price_label: "¥20/月", days_until_expiry: 90 },
      { name: "N3", price_label: "永久免费", days_until_expiry: null },
    ],
    { USD: 7.0 }
  );
  // $3/mo * 7.0 = ¥21/mo + ¥20/mo = ¥41/mo => ¥492/yr; 30d renewal = N1 ($36 * 7.0 = ¥252)
  assert.equal(finSummary.monthlyTotalCny, 41);
  assert.equal(finSummary.yearlyTotalCny, 492);
  assert.equal(finSummary.pricedCount, 2);
  assert.equal(finSummary.freeCount, 1);
  assert.equal(finSummary.renewals30dCount, 1);
  assert.equal(finSummary.renewals30dAmountCny, 252);

  // 5. Upgrade script JSONC parser handles comments + URLs inside strings cleanly and detects template placeholders
  const exampleRaw = readFileSync(resolve(root, "wrangler.example.jsonc"), "utf-8");
  const parsedMeta = upgradeHelper.extractWranglerUpgradeMeta(exampleRaw);
  assert.equal(parsedMeta.dbName, "quietpulse-db");
  assert.equal(upgradeHelper.isPlaceholderDatabaseId(parsedMeta.dbId), true);
  assert.equal(upgradeHelper.isPlaceholderDatabaseId("REPLACE_WITH_YOUR_UUID"), true);
  assert.equal(upgradeHelper.isPlaceholderDatabaseId("a1b2c3d4-e5f6-4789-abcd-0123456789ef"), false);
});

test("Bilingual English alert templates (alertLocale='en') format Offline, OOM, Traffic, and Weekly Digest in English", async () => {
  const db = createTestD1();
  const env = {
    DB: db,
    SESSION_SECRET: "en-locale-vault-secret-1234567890",
    ADMIN_PASSWORD: "StrongPassword!2026",
    ALERT_EMAIL_PROVIDER: "none",
  };

  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        alertLocale: "en",
        provider: "none",
        ntfyEnabled: true,
        ntfyTopicUrl: "https://ntfy.sh/qp_en_test_topic",
        resourceAlertsEnabled: true,
      }),
    }),
    env
  );

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "London-Edge",
          region_code: "GB",
          region_label: "London",
          monthly_quota_gb: 100,
          offline_threshold_sec: 180,
        }),
      }),
      env
    )
  ).json();

  const sentPayloads = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    sentPayloads.push(JSON.parse(String(init?.body || "{}")));
    return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
  };

  try {
    const t0 = Math.floor(Date.now() / 1000) - 300;
    const GB = 1024 ** 3;
    // Baseline
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: t0,
              boot_id: "b-en-1",
              uptime_sec: 500,
              cpu_pct: 5,
              load_1: 0.1,
              mem_used_bytes: 200 * 1024 * 1024,
              mem_total_bytes: 1024 * 1024 * 1024,
              disk_used_bytes: 2 * GB,
              disk_total_bytes: 20 * GB,
              rx_total_bytes: 0,
              tx_total_bytes: 0,
              nic: "eth0",
              oom_kills: 0,
            },
          ],
        }),
      }),
      env
    );

    // Trigger OOM + 85% traffic in English
    await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}` },
        body: JSON.stringify({
          samples: [
            {
              ts: t0 + 60,
              boot_id: "b-en-1",
              uptime_sec: 560,
              cpu_pct: 8,
              load_1: 0.2,
              mem_used_bytes: 200 * 1024 * 1024,
              mem_total_bytes: 1024 * 1024 * 1024,
              disk_used_bytes: 2 * GB,
              disk_total_bytes: 20 * GB,
              rx_total_bytes: 45 * GB,
              tx_total_bytes: 40 * GB,
              nic: "eth0",
              oom_kills: 2,
            },
          ],
        }),
      }),
      env
    );

    assert.equal(sentPayloads.length, 2);
    assert.ok(sentPayloads.some((p) => p.title.includes("[Traffic 80%]") && p.message.includes("Summary:")));
    assert.ok(sentPayloads.some((p) => p.title.includes("[OOM Kill]") && p.message.includes("New OOM kills: +2")));

    // Weekly Digest in English
    sentPayloads.length = 0;
    const digResp = await api.handleSendDigestNow(env);
    assert.equal(digResp.status, 200);
    assert.equal(sentPayloads.length, 1);
    assert.ok(sentPayloads[0].title.includes("[Weekly Health Digest]"));
    assert.ok(sentPayloads[0].message.includes("Fleet status:"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("v1.5.0 M3: TCP sustained alerts, Custom Template Webhook escaping/SSRF, Direct SMTP mock sockets, and 3 email templates", async () => {
  // 1. Sustained TCP alerts (bits 8 & 16): 0 extra D1 reads on low-TCP healthy ticks, 3-tick trigger & <=80% recovery
  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    SESSION_SECRET: "m3-test-vault-master-secret-987654321",
    ADMIN_PASSWORD: "m3-admin-password",
    ALERT_EMAIL_PROVIDER: "console",
  };

  const setTcpResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "console",
        resourceAlertsEnabled: true,
        tcpInuseAlertThreshold: 1000,
        tcpTwAlertThreshold: 2000,
      }),
    }),
    env
  );
  assert.equal(setTcpResp.status, 200);

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "TCP-Guard-Node", region_code: "JP" }),
      }),
      env
    )
  ).json();

  const baseTs = Math.floor(Date.now() / 1000) - 360;
  const sendTcpTick = async (offsetSec, tcpInuse, tcpTw) => {
    const resp = await ingest.handleAgentReport(
      new Request("https://pulse.example.com/api/v1/report", {
        method: "POST",
        headers: { Authorization: `Bearer ${cr.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          samples: [
            {
              ts: baseTs + offsetSec,
              boot_id: "boot-tcp-1",
              uptime_sec: 1000 + offsetSec,
              cpu_pct: 10,
              load_1: 0.2,
              mem_used_bytes: 200,
              mem_total_bytes: 1000,
              disk_used_bytes: 200,
              disk_total_bytes: 1000,
              rx_total_bytes: 1000 + offsetSec * 10,
              tx_total_bytes: 1000 + offsetSec * 10,
              tcp_inuse: tcpInuse,
              tcp_tw: tcpTw,
              tcp_orphan: 2,
              nic: "eth0",
            },
          ],
        }),
      }),
      env
    );
    assert.equal(resp.status, 200);
  };

  // Baseline healthy low-TCP tick must NOT query kv_meta('notify_settings')
  queryLog.length = 0;
  await sendTcpTick(0, 45, 12);
  assert.equal(
    queryLog.some((q) => q.includes("kv_meta")),
    false,
    "healthy low-TCP tick must incur 0 kv_meta D1 reads"
  );

  // 2 high tcp_inuse ticks -> streak=2, mask still 0
  await sendTcpTick(60, 1200, 50);
  await sendTcpTick(120, 1250, 60);
  let srvState = await db
    .prepare("SELECT tcp_high_streak, resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.tcp_high_streak, 2);
  assert.equal(srvState.resource_alert_mask, 0);

  // 3rd consecutive high tick -> bit 8 triggered!
  await sendTcpTick(180, 1300, 70);
  srvState = await db
    .prepare("SELECT tcp_high_streak, resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.tcp_high_streak, 3);
  assert.equal(srvState.resource_alert_mask, 8);
  assert.ok(webFormat.describeResourceAlertMask(8).length === 1);

  // Drop to <= 80% of 1000 (750) -> bit 8 cleared & recovery logged
  await sendTcpTick(240, 750, 40);
  srvState = await db
    .prepare("SELECT tcp_high_streak, resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.resource_alert_mask, 0);
  assert.equal(srvState.tcp_high_streak, 0);

  // 3 consecutive high tcp_tw ticks -> bit 16 triggered, then recovers <= 1600
  await sendTcpTick(270, 80, 2100);
  await sendTcpTick(300, 80, 2200);
  await sendTcpTick(330, 80, 2300);
  srvState = await db
    .prepare("SELECT resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.resource_alert_mask, 16);
  assert.ok(webFormat.describeResourceAlertMask(16).length === 1);

  await sendTcpTick(360, 80, 1500);
  srvState = await db
    .prepare("SELECT resource_alert_mask FROM servers WHERE id = ?")
    .bind(cr.id)
    .first();
  assert.equal(srvState.resource_alert_mask, 0);

  // 2. Custom Template Webhook: validation, JSON/form context-aware escaping, SSRF/redirect defense & anti-exfiltration
  const badUrlResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ customWebhookUrl: "http://hooks.example.com/notify" }),
    }),
    env
  );
  assert.equal(badUrlResp.status, 400);

  const badIpResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ customWebhookUrl: "https://127.0.0.1/hook" }),
    }),
    env
  );
  assert.equal(badIpResp.status, 400);

  const badHeaderResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ customWebhookHeaderName: "Host" }),
    }),
    env
  );
  assert.equal(badHeaderResp.status, 400);

  const badJsonTplResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        customWebhookContentType: "application/json",
        customWebhookBodyTemplate: '{"broken": {{subject}}',
      }),
    }),
    env
  );
  assert.equal(badJsonTplResp.status, 400);

  // Context-aware JSON injection resistance
  const evilMsg = {
    serverId: "evil-1",
    serverName: 'Node","injected":true,"x":"line1\nline2\\end',
    severity: "critical",
    subject: 'Alert "quoted" & param=1',
    summary: "Summary&extra=hacked",
    details: ['CPU "99%"', "Path C:\\temp"],
    occurredAtSec: 1797678000,
  };
  const renderedJson = notify.renderWebhookTemplate(
    '{"server":"{{server}}","subject":"{{subject}}","details":"{{details}}"}',
    "application/json",
    evilMsg,
    "en"
  );
  const parsedRendered = JSON.parse(renderedJson);
  assert.equal(parsedRendered.server, evilMsg.serverName);
  assert.equal(Object.prototype.hasOwnProperty.call(parsedRendered, "injected"), false);

  // Context-aware form-urlencoded injection resistance
  const renderedForm = notify.renderWebhookTemplate(
    "title={{subject}}&desp={{summary}}",
    "application/x-www-form-urlencoded",
    evilMsg,
    "zh"
  );
  const formParams = new URLSearchParams(renderedForm);
  assert.equal(formParams.get("title"), evilMsg.subject);
  assert.equal(formParams.get("desp"), evilMsg.summary);
  assert.equal(formParams.get("extra"), null);

  // Save valid Custom Webhook + encrypted Header secret
  const saveWhResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "none",
        customWebhookEnabled: true,
        customWebhookUrl: "https://hooks.example.com/v1/alert?token=wh_secret_9988",
        customWebhookContentType: "application/json",
        customWebhookBodyTemplate: '{"title":"{{subject}}","node":"{{server}}"}',
        customWebhookHeaderName: "X-Webhook-Token",
        customWebhookHeaderValue: "Bearer hdr_secret_4455",
      }),
    }),
    env
  );
  assert.equal(saveWhResp.status, 200);

  // Anti-exfiltration: changing webhook URL without re-entering saved header secret MUST fail (400)
  const hijackWhResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ customWebhookUrl: "https://attacker.example.com/steal" }),
    }),
    env
  );
  assert.equal(hijackWhResp.status, 400);

  // Dispatch Custom Webhook: 302 redirect rejected; 200 succeeds with custom header & escaped JSON
  const origFetch = globalThis.fetch;
  let capturedWhReq = null;
  try {
    globalThis.fetch = async (url, init) => {
      capturedWhReq = { url: String(url), init };
      return new Response("", { status: 302, headers: { Location: "https://internal.local/" } });
    };
    const redirRes = await notify.dispatchAlert(env, evilMsg, true);
    assert.equal(redirRes.sent, false);
    assert.match(redirRes.error || "", /302/);

    globalThis.fetch = async (url, init) => {
      capturedWhReq = { url: String(url), init };
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const okWhRes = await notify.dispatchAlert(env, evilMsg, true);
    assert.equal(okWhRes.sent, true);
    assert.equal(okWhRes.channel, "custom_webhook");
    assert.equal(capturedWhReq.init.redirect, "manual");
    assert.equal(capturedWhReq.init.headers["X-Webhook-Token"], "Bearer hdr_secret_4455");
    assert.equal(JSON.parse(capturedWhReq.init.body).node, evilMsg.serverName);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Direct SMTP over Mock Sockets: port 25 rejection, anti-exfiltration, 465 implicit TLS + HTML card, 587 STARTTLS + AUTH LOGIN + dot-stuffing
  const port25Resp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ provider: "smtp", smtpHost: "smtp.qq.com", smtpPort: 25 }),
    }),
    env
  );
  assert.equal(port25Resp.status, 400);

  const mismatchSecResp = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "smtp",
        smtpHost: "smtp.qq.com",
        smtpPort: 465,
        smtpSecurity: "starttls",
      }),
    }),
    env
  );
  assert.equal(mismatchSecResp.status, 400);

  // Helper to create an interactive Mock Cloudflare Socket
  function createMockSmtpConnect(handler) {
    const trace = {
      connectOpts: null,
      startTlsCalled: false,
      commands: [],
      dataBody: "",
    };
    const connectFn = (addr, opts) => {
      trace.connectOpts = { addr, opts };
      let inData = false;
      let dataBuf = "";
      let isTls = opts.secureTransport === "on";
      let readCtrl = null;

      const makeStreamPair = () => {
        const readable = new ReadableStream({
          start(controller) {
            readCtrl = controller;
          },
        });
        let lineBuf = "";
        const writable = new WritableStream({
          write(chunk) {
            const text = new TextDecoder().decode(chunk);
            if (inData) {
              dataBuf += text;
              if (dataBuf.endsWith("\r\n.\r\n")) {
                trace.dataBody = dataBuf;
                inData = false;
                dataBuf = "";
                const reply = handler("DATA_END", { isTls });
                if (reply) readCtrl.enqueue(new TextEncoder().encode(`${reply}\r\n`));
              }
              return;
            }
            lineBuf += text;
            while (lineBuf.includes("\r\n")) {
              const idx = lineBuf.indexOf("\r\n");
              const line = lineBuf.slice(0, idx);
              lineBuf = lineBuf.slice(idx + 2);
              trace.commands.push({ line, isTls });
              if (line.toUpperCase() === "DATA") {
                inData = true;
              }
              const reply = handler(line, { isTls });
              if (reply) readCtrl.enqueue(new TextEncoder().encode(`${reply}\r\n`));
            }
          },
        });
        return { readable, writable };
      };

      let pair = makeStreamPair();
      // Emit initial 220 greeting
      readCtrl.enqueue(new TextEncoder().encode("220 mock.smtp.test ESMTP Ready\r\n"));

      const sock = {
        get readable() {
          return pair.readable;
        },
        get writable() {
          return pair.writable;
        },
        async close() {
          try {
            readCtrl?.close();
          } catch {
            // ignore
          }
        },
        startTls() {
          if (pair.readable.locked || pair.writable.locked) {
            throw new Error("Stream locks were NOT released before startTls()!");
          }
          trace.startTlsCalled = true;
          isTls = true;
          pair = makeStreamPair();
          return sock;
        },
      };
      return sock;
    };
    return { connectFn, trace };
  }

  // Save SMTP 465 SSL/TLS + card_html
  const saveSmtp465 = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "smtp",
        emailFrom: "alerts@example.com",
        emailTo: "ops@example.com",
        emailTemplate: "card_html",
        customWebhookEnabled: false,
        smtpHost: "smtp.qq.com",
        smtpPort: 465,
        smtpSecurity: "tls",
        smtpUser: "alerts@example.com",
        smtpPass: "qq_auth_code_998877",
      }),
    }),
    env
  );
  assert.equal(saveSmtp465.status, 200);

  // Anti-exfiltration: changing SMTP host without re-entering password MUST fail (400)
  const hijackSmtpHost = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ smtpHost: "evil.example.com" }),
    }),
    env
  );
  assert.equal(hijackSmtpHost.status, 400);

  // Backup export must NOT leak SMTP password or Custom Webhook URL/header secrets
  const bkp = await (await api.handleBackupExport(env)).json();
  const bkpStr = JSON.stringify(bkp);
  assert.equal(bkpStr.includes("qq_auth_code_998877"), false);
  assert.equal(bkpStr.includes("wh_secret_9988"), false);
  assert.equal(bkpStr.includes("hdr_secret_4455"), false);
  assert.equal(bkp.notify.emailTemplate, "card_html");
  assert.equal(bkp.notify.smtpHost, "smtp.qq.com");

  // Dispatch via 465 TLS mock socket with card_html multipart/alternative
  const mock465 = createMockSmtpConnect((line) => {
    if (line === "DATA_END") return "250 2.0.0 Queued";
    if (line.startsWith("EHLO ")) return "250-smtp.qq.com\r\n250 AUTH PLAIN LOGIN";
    if (line.startsWith("AUTH PLAIN ")) return "235 2.7.0 Auth OK";
    if (line.startsWith("MAIL FROM:")) return "250 2.1.0 OK";
    if (line.startsWith("RCPT TO:")) return "250 2.1.5 OK";
    if (line === "DATA") return "354 End data with <CR><LF>.<CR><LF>";
    if (line === "QUIT") return "221 Bye";
    return "500 Unknown";
  });
  notify.setSmtpConnectForTest(mock465.connectFn);
  try {
    const smtpRes = await notify.dispatchAlert(
      env,
      {
        serverId: "edge-01",
        serverName: "<script>alert(1)</script> Node",
        severity: "critical",
        subject: "[离线告警] Edge-01 离线",
        summary: "连续 3 分钟未收到心跳",
        details: ["最后在线: 12:00"],
        occurredAtSec: 1797678000,
      },
      true
    );
    assert.equal(smtpRes.sent, true);
    assert.equal(smtpRes.channel, "smtp");
    assert.equal(mock465.trace.connectOpts.opts.secureTransport, "on");
    assert.equal(mock465.trace.connectOpts.addr.port, 465);
    assert.match(mock465.trace.dataBody, /multipart\/alternative/);
    assert.match(mock465.trace.dataBody, /text\/plain; charset="UTF-8"/);
    assert.match(mock465.trace.dataBody, /text\/html; charset="UTF-8"/);
    // Verify HTML card escapes <script>
    const htmlCard = notify.formatAlertHtml(
      {
        serverId: "edge-01",
        serverName: "<script>alert(1)</script>",
        severity: "critical",
        subject: "Test",
        summary: "Summary",
        details: [],
        occurredAtSec: 1797678000,
      },
      "zh"
    );
    assert.equal(htmlCard.includes("<script>"), false);
    assert.equal(htmlCard.includes("&lt;script&gt;"), true);
  } finally {
    notify.setSmtpConnectForTest(null);
  }

  // Test 587 STARTTLS + lock release + second EHLO + AUTH LOGIN fallback + RFC 5321 dot-stuffing + CRLF sanitize
  let loginStep = 0;
  const mock587 = createMockSmtpConnect((line, ctx) => {
    if (line === "DATA_END") return "250 OK";
    if (line.startsWith("EHLO ")) {
      return ctx.isTls
        ? "250-smtp.office365.com\r\n250 AUTH LOGIN"
        : "250-smtp.office365.com\r\n250 STARTTLS";
    }
    if (line === "STARTTLS") return "220 Ready to start TLS";
    if (line === "AUTH LOGIN") {
      loginStep = 1;
      return "334 VXNlcm5hbWU6";
    }
    if (loginStep === 1) {
      loginStep = 2;
      return "334 UGFzc3dvcmQ6";
    }
    if (loginStep === 2) {
      loginStep = 3;
      return "235 Auth succeeded";
    }
    if (line.startsWith("MAIL FROM:")) return "250 OK";
    if (line.startsWith("RCPT TO:")) return "250 OK";
    if (line === "DATA") return "354 Start mail input";
    if (line === "QUIT") return "221 Bye";
    return "500 Unknown";
  });

  await smtp.sendSmtpMail({
    host: "smtp.office365.com",
    port: 587,
    security: "starttls",
    user: "alerts@outlook.com",
    pass: "outlook_app_pass_1234",
    from: "alerts@outlook.com\r\nRCPT TO:<evil@attacker.com>",
    to: "ops@example.com",
    rawMime: "Subject: DotTest\r\n\r\n.leading-dot-line\r\nnormal-line",
    connectFn: mock587.connectFn,
  });
  assert.equal(mock587.trace.connectOpts.opts.secureTransport, "starttls");
  assert.equal(mock587.trace.startTlsCalled, true);
  const ehloCmds = mock587.trace.commands.filter((c) => c.line.startsWith("EHLO "));
  assert.equal(ehloCmds.length, 2);
  assert.equal(ehloCmds[0].isTls, false);
  assert.equal(ehloCmds[1].isTls, true);
  assert.ok(mock587.trace.commands.some((c) => c.line === "AUTH LOGIN" && c.isTls));
  // CRLF injection stripped from MAIL FROM
  const mailFromCmd = mock587.trace.commands.find((c) => c.line.startsWith("MAIL FROM:"));
  assert.equal(mailFromCmd.line.includes("\r"), false);
  assert.equal(mailFromCmd.line.includes("\n"), false);
  // RFC 5321 dot-stuffing doubled leading "." line
  assert.ok(mock587.trace.dataBody.includes("\r\n..leading-dot-line\r\n"));

  // Compact email template formatting check
  const compactText = notify.formatAlertCompactText(evilMsg, "en");
  assert.ok(compactText.includes("Node: "));
  assert.ok(compactText.includes("\r\n"));
});

test("v1.6.0 M1: Node tags, Quick Enroll preset_tags, per-node alert_overrides, Quiet Hours & backup roundtrip", async () => {
  const db = createTestD1();
  const env = {
    DB: db,
    ALERT_EMAIL_PROVIDER: "console",
  };

  // 1. Governance helpers: tag sanitization, alert_overrides validation, batch upgrade quoting
  const tagsClean = governance.sanitizeServerTags([
    "Prod",
    "prod",
    " 落地\x00 ",
    "a".repeat(25),
    "t4",
    "t5",
    "t6",
    "t7",
    "t8",
    "t9",
  ]);
  assert.deepEqual(tagsClean, ["Prod", "落地", "a".repeat(20), "t4", "t5", "t6", "t7", "t8"]);
  assert.deepEqual(webFormat.parseTagInput("Prod, prod， 建站; web"), ["Prod", "建站", "web"]);

  const strippedOv = governance.sanitizeAlertOverrides({ unknown_key: 10 });
  assert.equal(strippedOv.ok, true);
  assert.deepEqual(strippedOv.value, {});
  assert.equal(governance.sanitizeAlertOverrides({ cpu_pct: 101 }).ok, false);
  assert.equal(governance.sanitizeAlertOverrides({ tcp_inuse: 50 }).ok, false);
  assert.equal(governance.sanitizeAlertOverrides({ cpu_pct: 0, disk_pct: 95, oom_enabled: false }).ok, true);

  const batchWithHosts = webFormat.buildBatchUpgradeCommand("https://pulse.example.com", [
    "tokyo-edge-01",
    "sg-node-02",
  ]);
  assert.ok(batchWithHosts.includes("for h in tokyo-edge-01 sg-node-02; do"));
  const batchEscaped = webFormat.buildBatchUpgradeCommand("https://pulse.example.com", ["host;rm -rf /"]);
  assert.ok(batchEscaped.includes("'host;rm -rf /'"));

  // 2. Server CRUD with tags & alert_overrides + invalid override returns 400
  const badOvResp = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({ name: "BadOv", alert_overrides: { disk_pct: 120 } }),
    }),
    env
  );
  assert.equal(badOvResp.status, 400);

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "Build-Runner-01",
          tags: ["CI", "ci", "prod", "build"],
          alert_overrides: {
            cpu_pct: 0, // disabled on build runner
            disk_pct: 95, // raised from global 80%
            oom_enabled: false, // OOM suppressed on this host
          },
        }),
      }),
      env
    )
  ).json();
  assert.equal(cr.ok, true);

  const ov1 = await (await api.handleOverview(env)).json();
  const s1 = ov1.servers.find((s) => s.id === cr.id);
  assert.deepEqual(s1.tags, ["CI", "prod", "build"]);
  assert.deepEqual(s1.alert_overrides, { cpu_pct: 0, disk_pct: 95, oom_enabled: false });

  // 3. Quick Enroll with preset_tags carries tags onto auto-registered server
  const enTokResp = await enroll.handleCreateEnrollToken(
    new Request("https://pulse.example.com/api/v1/enroll-tokens", {
      method: "POST",
      body: JSON.stringify({ ttl_minutes: 30, preset_name: "Enrolled-Edge", preset_tags: ["Edge", "JP", "edge"] }),
    }),
    env
  );
  assert.equal(enTokResp.status, 200);
  const enTok = await enTokResp.json();
  assert.deepEqual(enTok.preset_tags, ["Edge", "JP"]);

  const enResp = await enroll.handleAgentEnroll(
    new Request("https://pulse.example.com/api/v1/enroll", {
      method: "POST",
      headers: { Authorization: `Bearer ${enTok.enroll_key}` },
      body: JSON.stringify({ hostname: "edge-host", os: "Debian 12", arch: "amd64", nic: "eth0" }),
    }),
    env
  );
  assert.equal(enResp.status, 200);
  const enrolled = await enResp.json();
  assert.deepEqual(enrolled.tags, ["Edge", "JP"]);

  // 4. Per-node alert_overrides runtime behavior in ingest:
  //    Global resource alerts: CPU 80% / 2m, Disk 80%, enabled.
  //    Build-Runner-01 has cpu_pct=0, disk_pct=95, oom_enabled=false:
  //    -> 95% CPU + 88% Disk + oom_kills=2 must NOT trigger any resource alert;
  //    -> 96% Disk MUST trigger disk alert!
  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "console",
        resourceAlertsEnabled: true,
        cpuAlertPct: 80,
        cpuAlertMinutes: 2,
        diskAlertPct: 80,
        inodeAlertPct: 90,
      }),
    }),
    env
  );

  const GB = 1024 ** 3;
  const t0 = Math.floor(Date.now() / 1000) - 300;
  // Baseline sample (boot b1, oom_kills=0)
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0,
            boot_id: "b-ov-1",
            uptime_sec: 100,
            cpu_pct: 95,
            load_1: 2,
            mem_used_bytes: 200,
            mem_total_bytes: 1000,
            disk_used_bytes: 88 * GB,
            disk_total_bytes: 100 * GB,
            rx_total_bytes: 1000,
            tx_total_bytes: 1000,
            nic: "eth0",
            oom_kills: 0,
          },
          {
            ts: t0 + 60,
            boot_id: "b-ov-1",
            uptime_sec: 160,
            cpu_pct: 96,
            load_1: 2,
            mem_used_bytes: 200,
            mem_total_bytes: 1000,
            disk_used_bytes: 88 * GB,
            disk_total_bytes: 100 * GB,
            rx_total_bytes: 2000,
            tx_total_bytes: 2000,
            nic: "eth0",
            oom_kills: 2,
          },
        ],
      }),
    }),
    env
  );
  let resEvs = (
    await db
      .prepare("SELECT * FROM events WHERE server_id=? AND category='resource' ORDER BY id ASC")
      .bind(cr.id)
      .all()
  ).results;
  assert.equal(
    resEvs.length,
    1,
    "cpu_pct=0 and disk_pct=95 (>88%) must produce zero CPU/Disk events; OOM is audit-logged silently"
  );
  assert.ok(resEvs[0].title.includes("OOM Kill"));
  assert.equal(resEvs[0].notified, 0, "oom_enabled=false must suppress external push");
  assert.ok(resEvs[0].detail.includes("关闭 OOM 告警推送"));

  // Push disk to 96% -> exceeds per-node override 95%
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0 + 120,
            boot_id: "b-ov-1",
            uptime_sec: 220,
            cpu_pct: 97,
            load_1: 2,
            mem_used_bytes: 200,
            mem_total_bytes: 1000,
            disk_used_bytes: 96 * GB,
            disk_total_bytes: 100 * GB,
            rx_total_bytes: 3000,
            tx_total_bytes: 3000,
            nic: "eth0",
            oom_kills: 2,
          },
        ],
      }),
    }),
    env
  );
  resEvs = (
    await db
      .prepare("SELECT * FROM events WHERE server_id=? AND category='resource' ORDER BY id ASC")
      .bind(cr.id)
      .all()
  ).results;
  assert.equal(resEvs.length, 2);
  assert.ok(resEvs[1].title.includes("磁盘空间预警"));
  assert.equal(resEvs[1].notified, 1);

  // 5. Quiet Hours window math (same-day and cross-midnight) + dispatchAlert suppression & critical breakthrough
  // 2026-06-15T18:30:00Z -> UTC+8 is 2026-06-16 02:30 (inside 01:00..07:00)
  const utcAt0230CN = Math.floor(Date.UTC(2026, 5, 15, 18, 30, 0) / 1000);
  // 2026-06-15T15:30:00Z -> UTC+8 is 2026-06-15 23:30 (inside 23:00..07:00, outside 01:00..07:00)
  const utcAt2330CN = Math.floor(Date.UTC(2026, 5, 15, 15, 30, 0) / 1000);
  // 2026-06-16T02:00:00Z -> UTC+8 is 2026-06-16 10:00 (outside both)
  const utcAt1000CN = Math.floor(Date.UTC(2026, 5, 16, 2, 0, 0) / 1000);

  const qSameDay = {
    quietHoursEnabled: true,
    quietHoursStart: "01:00",
    quietHoursEnd: "07:00",
    quietHoursTzOffsetMin: 480,
  };
  const qOvernight = {
    quietHoursEnabled: true,
    quietHoursStart: "23:00",
    quietHoursEnd: "07:00",
    quietHoursTzOffsetMin: 480,
  };
  assert.equal(notify.isWithinQuietHours(utcAt0230CN, qSameDay), true);
  assert.equal(notify.isWithinQuietHours(utcAt2330CN, qSameDay), false);
  assert.equal(notify.isWithinQuietHours(utcAt2330CN, qOvernight), true);
  assert.equal(notify.isWithinQuietHours(utcAt0230CN, qOvernight), true);
  assert.equal(notify.isWithinQuietHours(utcAt1000CN, qOvernight), false);

  // Enable Quiet Hours 23:00 -> 07:00 UTC+8 with allowCritical=true
  const qSave = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        quietHoursEnabled: true,
        quietHoursStart: "23:00",
        quietHoursEnd: "07:00",
        quietHoursTzOffsetMin: 480,
        quietHoursAllowCritical: true,
      }),
    }),
    env
  );
  assert.equal(qSave.status, 200);

  // warn alert during Quiet Hours -> suppressed (channel: quiet_hours), forceSend=false
  const warnSuppressed = await notify.dispatchAlert(
    env,
    {
      serverId: cr.id,
      serverName: "Build-Runner-01",
      severity: "warn",
      subject: "Disk 90%",
      summary: "Disk high",
      details: [],
      occurredAtSec: utcAt2330CN,
    },
    false
  );
  assert.equal(warnSuppressed.sent, false);
  assert.equal(warnSuppressed.channel, "quiet_hours");

  // critical alert during Quiet Hours with allowCritical=true -> breaks through!
  const critAllowed = await notify.dispatchAlert(
    env,
    {
      serverId: cr.id,
      serverName: "Build-Runner-01",
      severity: "critical",
      subject: "Node Offline",
      summary: "Offline",
      details: [],
      occurredAtSec: utcAt2330CN,
    },
    false
  );
  assert.equal(critAllowed.sent, true);

  // Manual test (forceSend=true) bypasses Quiet Hours even for info severity
  const testBypass = await notify.dispatchAlert(
    env,
    {
      serverId: "test",
      serverName: "QuietPulse",
      severity: "info",
      subject: "Manual Test",
      summary: "Test",
      details: [],
      occurredAtSec: utcAt2330CN,
    },
    true
  );
  assert.equal(testBypass.sent, true);

  // With quietHoursAllowCritical=false -> even critical is suppressed during Quiet Hours
  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ quietHoursAllowCritical: false }),
    }),
    env
  );
  const critBlocked = await notify.dispatchAlert(
    env,
    {
      serverId: cr.id,
      serverName: "Build-Runner-01",
      severity: "critical",
      subject: "Node Offline",
      summary: "Offline",
      details: [],
      occurredAtSec: utcAt0230CN,
    },
    false
  );
  assert.equal(critBlocked.sent, false);
  assert.equal(critBlocked.channel, "quiet_hours");

  // End-to-end ingest during Quiet Hours: set 00:00..23:59 UTC+8 (always quiet),
  // trigger warn Disk alert on Enrolled-Edge -> event logged with notified=0, notify_channel='quiet_hours',
  // and resource_alert_mask advances without retry storm.
  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        quietHoursEnabled: true,
        quietHoursStart: "00:00",
        quietHoursEnd: "23:59",
        quietHoursTzOffsetMin: 480,
        quietHoursAllowCritical: true,
      }),
    }),
    env
  );
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${enrolled.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0 + 180,
            boot_id: "b-quiet-1",
            uptime_sec: 300,
            cpu_pct: 10,
            load_1: 0.2,
            mem_used_bytes: 200,
            mem_total_bytes: 1000,
            disk_used_bytes: 92 * GB,
            disk_total_bytes: 100 * GB,
            rx_total_bytes: 1000,
            tx_total_bytes: 1000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  const quietSrv = await db
    .prepare("SELECT resource_alert_mask, notify_retry_at FROM servers WHERE id=?")
    .bind(enrolled.id)
    .first();
  assert.equal((quietSrv.resource_alert_mask & 2) !== 0, true, "disk alert bit must advance under Quiet Hours");
  assert.equal(quietSrv.notify_retry_at, 0, "Quiet Hours suppression must not schedule failure retry");
  const quietEv = await db
    .prepare("SELECT notified, notify_channel FROM events WHERE server_id=? AND category='resource' ORDER BY id DESC LIMIT 1")
    .bind(enrolled.id)
    .first();
  assert.equal(quietEv.notified, 0);
  assert.equal(quietEv.notify_channel, "quiet_hours");

  // Restore 23:00..07:00 + allowCritical=false before backup roundtrip check
  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        quietHoursEnabled: true,
        quietHoursStart: "23:00",
        quietHoursEnd: "07:00",
        quietHoursTzOffsetMin: 480,
        quietHoursAllowCritical: false,
      }),
    }),
    env
  );

  // 6. Backup export/import preserves tags, alert_overrides, inodeAlertPct, and Quiet Hours
  const expJson = await (await api.handleBackupExport(env)).json();
  const expSrv = expJson.servers.find((s) => s.id === cr.id);
  assert.deepEqual(expSrv.tags, ["CI", "prod", "build"]);
  assert.deepEqual(expSrv.alert_overrides, { cpu_pct: 0, disk_pct: 95, oom_enabled: false });
  assert.equal(expJson.notify.quietHoursEnabled, true);
  assert.equal(expJson.notify.quietHoursStart, "23:00");
  assert.equal(expJson.notify.quietHoursEnd, "07:00");
  assert.equal(expJson.notify.quietHoursAllowCritical, false);
  assert.equal(expJson.notify.inodeAlertPct, 90);

  // Restore into a brand-new DB and verify lossless roundtrip
  const db2 = createTestD1();
  const env2 = { DB: db2, ALERT_EMAIL_PROVIDER: "console" };
  const impResp = await api.handleBackupImport(
    new Request("https://pulse.example.com/api/v1/backup/import", {
      method: "POST",
      body: JSON.stringify(expJson),
    }),
    env2
  );
  assert.equal(impResp.status, 200);
  const ov2 = await (await api.handleOverview(env2)).json();
  const restoredSrv = ov2.servers.find((s) => s.id === cr.id);
  assert.deepEqual(restoredSrv.tags, ["CI", "prod", "build"]);
  assert.deepEqual(restoredSrv.alert_overrides, { cpu_pct: 0, disk_pct: 95, oom_enabled: false });
  const set2 = await (await api.handleGetSettings(env2)).json();
  assert.equal(set2.notify.quietHoursEnabled, true);
  assert.equal(set2.notify.quietHoursStart, "23:00");
  assert.equal(set2.notify.quietHoursAllowCritical, false);
  assert.equal(set2.notify.inodeAlertPct, 90);
});

test("v1.6.0 M2: cpu_iowait_pct, Inode (bit 32), Read-Only FS (bit 64 critical breakthrough), temp_c & v1.5.x compat", async () => {
  const db = createTestD1();
  const env = { DB: db, ALERT_EMAIL_PROVIDER: "console" };

  // Enable resource alerts + always-on Quiet Hours (00:00..23:59) with allowCritical=true
  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        enabled: true,
        provider: "console",
        resourceAlertsEnabled: true,
        inodeAlertPct: 90,
        quietHoursEnabled: true,
        quietHoursStart: "00:00",
        quietHoursEnd: "23:59",
        quietHoursTzOffsetMin: 480,
        quietHoursAllowCritical: true,
      }),
    }),
    env
  );

  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "NAS-Storage-01" }),
      }),
      env
    )
  ).json();

  const GB = 1024 ** 3;
  const t0 = Math.floor(Date.now() / 1000) - 240;

  // 1. v1.5.x legacy payload (omits iowait/inode/ro_mounts/temp_c) works seamlessly
  const legacyResp = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0,
            boot_id: "b-m2-1",
            uptime_sec: 100,
            cpu_pct: 12,
            load_1: 0.4,
            mem_used_bytes: 200,
            mem_total_bytes: 1000,
            disk_used_bytes: 20 * GB,
            disk_total_bytes: 100 * GB,
            rx_total_bytes: 1000,
            tx_total_bytes: 1000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  assert.equal(legacyResp.status, 200);
  let ov = await (await api.handleOverview(env)).json();
  let srv = ov.servers.find((s) => s.id === cr.id);
  assert.equal(srv.cpu_iowait_pct, 0);
  assert.equal(srv.disk_inode_pct, 0);
  assert.deepEqual(srv.disk_ro_mounts, []);
  assert.equal(srv.temp_c, null);

  // 2. v1.6.0 telemetry: iowait=18.5%, inode=92.4% (warn -> suppressed by Quiet Hours),
  //    disk_ro_mounts=["/data"] (critical -> breaks through Quiet Hours!), temp_c=52.6
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0 + 60,
            boot_id: "b-m2-1",
            uptime_sec: 160,
            cpu_pct: 25,
            cpu_iowait_pct: 18.5,
            load_1: 1.2,
            mem_used_bytes: 300,
            mem_total_bytes: 1000,
            disk_used_bytes: 30 * GB,
            disk_total_bytes: 100 * GB,
            disk_inode_pct: 92.4,
            disk_ro_mounts: ["/data"],
            disk_mounts: [
              { path: "/", used_bytes: 10 * GB, total_bytes: 50 * GB, inode_pct: 15.0 },
              { path: "/data", used_bytes: 20 * GB, total_bytes: 50 * GB, inode_pct: 92.4, read_only: true },
            ],
            temp_c: 52.6,
            rx_total_bytes: 2000,
            tx_total_bytes: 2000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );

  ov = await (await api.handleOverview(env)).json();
  srv = ov.servers.find((s) => s.id === cr.id);
  assert.equal(srv.cpu_iowait_pct, 18.5);
  assert.equal(srv.disk_inode_pct, 92.4);
  assert.deepEqual(srv.disk_ro_mounts, ["/data"]);
  assert.equal(srv.temp_c, 52.6);
  assert.equal((srv.resource_alert_mask & 32) !== 0, true, "bit 32 (Inode) must be set");
  assert.equal((srv.resource_alert_mask & 64) !== 0, true, "bit 64 (ROFS) must be set");
  assert.equal(srv.disk_mounts[1].read_only, true);
  assert.equal(srv.disk_mounts[1].inode_pct, 92.4);

  const maskLabels = webFormat.describeResourceAlertMask(32 | 64);
  assert.equal(maskLabels.length, 2);

  const evs = (
    await db
      .prepare("SELECT severity, title, notified, notify_channel FROM events WHERE server_id=? AND category='resource' ORDER BY id ASC")
      .bind(cr.id)
      .all()
  ).results;
  assert.equal(evs.length, 2);
  // Inode 92.4% (<95%) is warn -> quiet_hours (notified=0)
  assert.ok(evs[0].title.includes("Inode"));
  assert.equal(evs[0].notified, 0);
  assert.equal(evs[0].notify_channel, "quiet_hours");
  // ROFS is critical -> breaks through Quiet Hours (notified=1)
  assert.ok(evs[1].title.includes("文件系统只读"));
  assert.equal(evs[1].severity, "critical");
  assert.equal(evs[1].notified, 1);

  // 3. Recovery: inode drops to 82% (<= 90-5=85%) and ro_mounts clears -> both bits clear
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0 + 120,
            boot_id: "b-m2-1",
            uptime_sec: 220,
            cpu_pct: 10,
            cpu_iowait_pct: 1.2,
            load_1: 0.3,
            mem_used_bytes: 200,
            mem_total_bytes: 1000,
            disk_used_bytes: 25 * GB,
            disk_total_bytes: 100 * GB,
            disk_inode_pct: 82.0,
            disk_ro_mounts: [],
            temp_c: 44.1,
            rx_total_bytes: 3000,
            tx_total_bytes: 3000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  ov = await (await api.handleOverview(env)).json();
  srv = ov.servers.find((s) => s.id === cr.id);
  assert.equal(srv.resource_alert_mask, 0, "both Inode and ROFS alert bits must clear on recovery");
  assert.deepEqual(srv.disk_ro_mounts, []);
  assert.equal(srv.temp_c, 44.1);

  // 4. Per-node rofs_enabled: false suppresses ROFS alert even when read-only mount reported
  await api.handleUpdateServer(
    cr.id,
    new Request(`https://pulse.example.com/api/v1/servers/${cr.id}`, {
      method: "PUT",
      body: JSON.stringify({ name: "NAS-Storage-01", alert_overrides: { rofs_enabled: false } }),
    }),
    env
  );
  await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: `Bearer ${cr.token}` },
      body: JSON.stringify({
        samples: [
          {
            ts: t0 + 180,
            boot_id: "b-m2-1",
            uptime_sec: 280,
            cpu_pct: 10,
            load_1: 0.2,
            mem_used_bytes: 200,
            mem_total_bytes: 1000,
            disk_used_bytes: 25 * GB,
            disk_total_bytes: 100 * GB,
            disk_ro_mounts: ["/mnt/ro-squashfs"],
            rx_total_bytes: 4000,
            tx_total_bytes: 4000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  ov = await (await api.handleOverview(env)).json();
  srv = ov.servers.find((s) => s.id === cr.id);
  assert.equal(srv.resource_alert_mask & 64, 0, "rofs_enabled=false must prevent ROFS alert bit");
});

test("v1.7.0 M2: 0011 resource_alert_state_json tracks duration & peak across all 7 bits with 0 extra heartbeat writes, ZH/EN recovery, and legacy fallback", async () => {
  const queryLog = [];
  const db = createTestD1(queryLog);
  const sentMessages = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("hooks.example.com")) {
      sentMessages.push(JSON.parse(String(init?.body || "{}")));
      return new Response("ok", { status: 200 });
    }
    return origFetch(url, init);
  };

  try {
    const env = {
      DB: db,
      ALERT_EMAIL_PROVIDER: "console",
      ADMIN_PASSWORD: "m2-password-2026",
      SESSION_SECRET: "m2-session-secret-0123456789abcdef0123456789",
    };

    // Enable webhook + all 7 resource alert thresholds (ZH first)
    const putZh = await api.handlePutSettings(
      new Request("https://pulse.example.com/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({
          enabled: true,
          provider: "none",
          alertLocale: "zh",
          resourceAlertsEnabled: true,
          customWebhookEnabled: true,
          customWebhookUrl: "https://hooks.example.com/quietpulse",
          cpuAlertPct: 80,
          cpuAlertMinutes: 3,
          diskAlertPct: 85,
          swapAlertPct: 70,
          tcpInuseAlertThreshold: 500,
          tcpTwAlertThreshold: 400,
          inodeAlertPct: 90,
        }),
      }),
      env
    );
    assert.equal(putZh.status, 200);

    const cr = await (
      await api.handleCreateServer(
        new Request("https://pulse.example.com/api/v1/servers", {
          method: "POST",
          body: JSON.stringify({ name: "M2-All7-Node", region_code: "JP", monthly_quota_gb: 1000 }),
        }),
        env
      )
    ).json();

    const GB = 1024 ** 3;
    const nowSec = Math.floor(Date.now() / 1000);
    const sendBatch = (samples) =>
      ingest.handleAgentReport(
        new Request("https://pulse.example.com/api/v1/report", {
          method: "POST",
          headers: { Authorization: `Bearer ${cr.token}` },
          body: JSON.stringify({ samples }),
        }),
        env
      );

    // 1. Trigger all 7 bits (CPU needs 3 ticks, TCP needs 3 ticks; Disk/Swap/Inode/ROFS trigger immediately)
    const highSample = (ts, overrides = {}) => ({
      ts,
      boot_id: "b-m2-all7",
      uptime_sec: 1000 + (ts - nowSec + 600),
      cpu_pct: 88.5,
      load_1: 3.1,
      mem_used_bytes: 900,
      mem_total_bytes: 1000,
      swap_used_bytes: 750 * 1024 * 1024,
      swap_total_bytes: 1000 * 1024 * 1024,
      disk_used_bytes: 88 * GB,
      disk_total_bytes: 100 * GB,
      disk_inode_pct: 91.5,
      disk_ro_mounts: ["/mnt/ro"],
      disk_mounts: [
        { path: "/", used_bytes: 20 * GB, total_bytes: 100 * GB, inode_pct: 10 },
        { path: "/mnt/ro", used_bytes: 88 * GB, total_bytes: 100 * GB, inode_pct: 91.5, read_only: true },
      ],
      tcp_inuse: 620,
      tcp_tw: 480,
      rx_total_bytes: 10000,
      tx_total_bytes: 10000,
      nic: "eth0",
      ...overrides,
    });

    await sendBatch([
      highSample(nowSec - 300),
      highSample(nowSec - 240),
      highSample(nowSec - 180),
    ]);

    let stateRow = await db
      .prepare("SELECT resource_alert_mask, resource_alert_state_json FROM servers WHERE id = ?")
      .bind(cr.id)
      .first();
    assert.equal(stateRow.resource_alert_mask, 1 | 2 | 4 | 8 | 16 | 32 | 64, "all 7 resource alert bits must be active");
    const st1 = JSON.parse(stateRow.resource_alert_state_json);
    for (const bit of ["1", "2", "4", "8", "16", "32", "64"]) {
      assert.ok(st1[bit] && st1[bit].since > 0, `bit ${bit} must record since`);
    }
    assert.equal(st1["1"].peak, 88.5);
    assert.equal(st1["2"].peak, 88);
    assert.equal(st1["2"].mount, "/mnt/ro");
    assert.equal(st1["64"].mount, "/mnt/ro");

    // Backdate `since` by 15 minutes so duration text is clearly non-zero ("15 分钟" / "15m")
    for (const bit of Object.keys(st1)) {
      st1[bit].since = nowSec - 900;
    }
    await db
      .prepare("UPDATE servers SET resource_alert_state_json = ? WHERE id = ?")
      .bind(JSON.stringify(st1), cr.id)
      .run();

    // 2. Sustained higher peak heartbeat: MUST update peaks inside the SINGLE heartbeat UPDATE servers (0 extra UPDATEs)
    queryLog.length = 0;
    await sendBatch([
      highSample(nowSec - 120, {
        cpu_pct: 97.4,
        swap_used_bytes: 910 * 1024 * 1024,
        disk_used_bytes: 94 * GB,
        disk_inode_pct: 96.2,
        disk_mounts: [
          { path: "/", used_bytes: 20 * GB, total_bytes: 100 * GB, inode_pct: 10 },
          { path: "/mnt/ro", used_bytes: 94 * GB, total_bytes: 100 * GB, inode_pct: 96.2, read_only: true },
        ],
        tcp_inuse: 980,
        tcp_tw: 770,
        rx_total_bytes: 20000,
        tx_total_bytes: 20000,
      }),
    ]);
    const serverUpdatesDuringSustained = queryLog.filter((q) => /^UPDATE\s+servers\b/i.test(q));
    assert.equal(
      serverUpdatesDuringSustained.length,
      1,
      `sustained alert peak update must use exactly 1 heartbeat UPDATE servers, got ${serverUpdatesDuringSustained.length}`
    );

    stateRow = await db
      .prepare("SELECT resource_alert_state_json FROM servers WHERE id = ?")
      .bind(cr.id)
      .first();
    const st2 = JSON.parse(stateRow.resource_alert_state_json);
    assert.equal(st2["1"].peak, 97.4);
    assert.equal(st2["2"].peak, 94);
    assert.equal(st2["4"].peak, 91);
    assert.equal(st2["8"].peak, 980);
    assert.equal(st2["16"].peak, 770);
    assert.equal(st2["32"].peak, 96.2);
    assert.ok(stateRow.resource_alert_state_json.length <= 512, "state JSON must stay <= 512 bytes");

    // 3. Recovery of all 7 bits in ZH -> checks duration + updated peaks + state reset to '{}'
    sentMessages.length = 0;
    await sendBatch([
      {
        ts: nowSec - 60,
        boot_id: "b-m2-all7",
        uptime_sec: 1600,
        cpu_pct: 15.0,
        load_1: 0.4,
        mem_used_bytes: 300,
        mem_total_bytes: 1000,
        swap_used_bytes: 50 * 1024 * 1024,
        swap_total_bytes: 1000 * 1024 * 1024,
        disk_used_bytes: 40 * GB,
        disk_total_bytes: 100 * GB,
        disk_inode_pct: 50.0,
        disk_ro_mounts: [],
        disk_mounts: [{ path: "/", used_bytes: 40 * GB, total_bytes: 100 * GB, inode_pct: 50 }],
        tcp_inuse: 50,
        tcp_tw: 20,
        rx_total_bytes: 30000,
        tx_total_bytes: 30000,
        nic: "eth0",
      },
    ]);

    stateRow = await db
      .prepare("SELECT resource_alert_mask, resource_alert_state_json FROM servers WHERE id = ?")
      .bind(cr.id)
      .first();
    assert.equal(stateRow.resource_alert_mask, 0);
    assert.equal(stateRow.resource_alert_state_json, "{}", "recovery of all bits must reset state JSON to '{}'");

    const recEvents = (
      await db
        .prepare(
          "SELECT title, detail FROM events WHERE server_id = ? AND category = 'resource' AND severity = 'ok' ORDER BY id ASC"
        )
        .bind(cr.id)
        .all()
    ).results;
    assert.equal(recEvents.length, 7, "all 7 bits must emit recovery events");
    const recCombined = recEvents.map((e) => `${e.title} | ${e.detail}`).join("\n");
    assert.ok(recCombined.includes("97.4%"), "CPU recovery must include peak 97.4%");
    assert.ok(recCombined.includes("94%"), "Disk recovery must include peak 94%");
    assert.ok(recCombined.includes("91%"), "Swap recovery must include peak 91%");
    assert.ok(recCombined.includes("980"), "TCP active recovery must include peak 980");
    assert.ok(recCombined.includes("770"), "TCP TIME_WAIT recovery must include peak 770");
    assert.ok(recCombined.includes("96.2%"), "Inode recovery must include peak 96.2%");
    assert.ok(recCombined.includes("/mnt/ro"), "ROFS recovery must include mount /mnt/ro");
    assert.ok(recCombined.includes("历时 15分钟"), "ZH recovery must include 15m duration");

    // 4. EN locale recovery + legacy pre-0011 graceful fallback (active bit with '{}')
    const putEn = await api.handlePutSettings(
      new Request("https://pulse.example.com/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({ alertLocale: "en" }),
      }),
      env
    );
    assert.equal(putEn.status, 200);
    // Simulate legacy pre-0011 active Disk bit (2) with empty state JSON '{}'
    // AND active CPU bit (1) with valid since+peak
    await db
      .prepare("UPDATE servers SET resource_alert_mask = ?, resource_alert_state_json = ? WHERE id = ?")
      .bind(1 | 2, JSON.stringify({ "1": { since: nowSec - 720, peak: 93.3 } }), cr.id)
      .run();

    sentMessages.length = 0;
    await sendBatch([
      {
        ts: nowSec,
        boot_id: "b-m2-all7",
        uptime_sec: 1660,
        cpu_pct: 12.0,
        load_1: 0.2,
        mem_used_bytes: 300,
        mem_total_bytes: 1000,
        disk_used_bytes: 35 * GB,
        disk_total_bytes: 100 * GB,
        rx_total_bytes: 40000,
        tx_total_bytes: 40000,
        nic: "eth0",
      },
    ]);

    assert.equal(sentMessages.length, 2, "EN recovery must dispatch both CPU and legacy Disk recovery");
    const cpuMsg = sentMessages.find((m) => String(m.title || "").includes("CPU"));
    const diskMsg = sentMessages.find((m) => String(m.title || "").includes("Disk"));
    assert.ok(cpuMsg && JSON.stringify(cpuMsg).includes("93.3%") && JSON.stringify(cpuMsg).includes("12m"));
    assert.ok(
      diskMsg &&
        !JSON.stringify(diskMsg).includes("NaN") &&
        !JSON.stringify(diskMsg).includes("undefined"),
      "legacy pre-0011 active alert with empty state JSON must recover cleanly"
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
