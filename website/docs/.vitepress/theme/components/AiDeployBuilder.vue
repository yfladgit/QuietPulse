<script setup lang="ts">
import { computed, ref } from "vue";

const domain = ref("");
const d1Region = ref<"apac" | "wnam" | "enam" | "weur" | "eeur">("apac");
const alertPref = ref<"panel-later" | "cf_email" | "im-only" | "resend">("panel-later");
const binaryMode = ref<"same-origin" | "edge-proxy" | "github-release">("same-origin");
const copied = ref(false);

const regionLabels: Record<string, string> = {
  apac: "apac（亚太，国内/日韩/新港推荐）",
  wnam: "wnam（北美西部）",
  enam: "enam（北美东部）",
  weur: "weur（西欧）",
  eeur: "eeur（东欧）",
};

const alertLabels: Record<string, string> = {
  "panel-later": "先完成部署上线，稍后我自己在面板图形界面配置企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy / 邮件",
  cf_email: "启用 Cloudflare 免费原生邮件 (cf_email)，发件域名与面板主域名一致",
  "im-only": "不使用邮件 (provider=none)，上线后我在面板「设置 → 通知」直接加密配置企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy",
  resend: "使用 Resend 邮件 API（部署后我再按指引配置 RESEND_API_KEY Secret）",
};

const binaryLabels: Record<string, string> = {
  "same-origin":
    "自动从官方 GitHub Release (latest/download) 拉取 amd64/arm64 二进制与 SHA256SUMS.txt，校验哈希后放入 worker/public/releases/ 同源托管（国内 VPS 安装更快，无需装 Go）",
  "edge-proxy":
    "在 worker/wrangler.jsonc 的 vars 中配置 AGENT_RELEASE_EDGE_PROXY=\"true\"，免本地 21MB 二进制上传，由 Cloudflare Worker 边缘按需缓存代理官方同版本 Release（0 D1 读写）",
  "github-release":
    "在 worker/wrangler.jsonc 的 vars 中配置 AGENT_RELEASE_BASE_URL=\"https://github.com/yfladgit/QuietPulse/releases/latest/download\" 直连官方 Release（免下载二进制）",
};

const generatedPrompt = computed(() => {
  const cleanDomain = domain.value.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const domainLine = cleanDomain
    ? `- 监控面板自定义域名：${cleanDomain}（已托管在我的 Cloudflare DNS 下）`
    : "- 监控面板自定义域名：尚未填写（请在阶段 2 向我询问）";

  const missingNote = cleanDomain
    ? "以上预设信息已提供，仅在遇到 Cloudflare 登录授权、ADMIN_PASSWORD 盲输或网络代理需求时暂停请我配合。"
    : "请先一次性向我询问缺失的「监控面板自定义域名」（以及是否需要指定发件邮箱前缀），收到我回复后再开始自动执行部署。";

  return `请作为我的全自动运维助手，帮我把开源项目 QuietPulse (https://github.com/yfladgit/QuietPulse) 从 0 到 1 部署到我的 Cloudflare 免费套餐账号并完成线上验收。

【我的部署偏好】
${domainLine}
- Cloudflare D1 数据库区域：${regionLabels[d1Region.value]}
- 告警通道偏好：${alertLabels[alertPref.value]}
- Linux Agent 二进制托管方式：${binaryLabels[binaryMode.value]}

【硬性安全与执行规范（必须严格遵守）】
1. 绝不要求我在聊天中发送明文密码、Cloudflare API Token 或微信/TG 密钥；绝不把任何真实 database_id、密码或个人邮箱提交到 Git。
2. 若当前是 Windows PowerShell 5.1，禁止使用 && 或 ||，请用分号 ; 并检查 $LASTEXITCODE；写入文件使用无 BOM UTF-8。
3. 严禁跳过本地测试（typecheck + pnpm test），严禁颠倒迁移与发版顺序（先 db:migrate:remote，再 deploy 和冒烟验收，最后升级节点 Agent）。

【请按以下 4 个阶段自动推进并交付】

### 阶段 1：环境自检与准备源码
- 检查当前目录是否已有 QuietPulse 代码；若没有则 git clone https://github.com/yfladgit/QuietPulse.git 并进入 worker/ 目录。
- 检测 git、node (>= 22.13)、pnpm (>= 9)。若缺 pnpm 请尝试自动安装（corepack enable 或 npm i -g pnpm）；若缺 Node 22+ 请给出我当前系统的最短安装命令并等我装好后继续。

### 阶段 2：确认缺失信息与 Cloudflare 授权
- ${missingNote}
- 在 worker/ 目录执行 pnpm install，并运行 npx wrangler whoami 检查登录状态；若未登录则运行 npx wrangler login 并提醒我在弹出的浏览器窗口点击授权（若遇网络连不上 CF API 或 GitHub，在 Windows 可检查系统代理并临时设置 $env:HTTPS_PROXY="http://127.0.0.1:<端口>"）。

### 阶段 3：自动建库、迁移、配置与发版
1. 从 wrangler.example.jsonc 复制生成 worker/wrangler.jsonc（保持 workers_dev: false；模板默认已为 ALERT_EMAIL_PROVIDER="none" 且不强制绑定 send_email），写入我的自定义域名、对应告警 provider 与托管选项（仅当选择 cf_email 时才取消注释 send_email 块）。
2. 检查是否已有同名 D1 数据库，若无则执行 npx wrangler d1 create quietpulse-db --location ${d1Region.value}，自动把输出的 database_id 填入 worker/wrangler.jsonc。
3. 执行远程与本地全量表结构迁移：pnpm run db:migrate:remote 与 pnpm run db:migrate:local（确认 0001–0009 全部成功）。
4. 安全写入 Secret：
   - 自动用 Node crypto 生成 256-bit 随机 SESSION_SECRET 并直接管道传入 npx wrangler secret put SESSION_SECRET（不落盘、不打印明文）。
   - 暂停并给我一条可在本机终端盲输执行的 \`npx wrangler secret put ADMIN_PASSWORD\` 命令（同时提供 Cloudflare 网页端 Settings → Variables and Secrets 替代入口），等我确认「已设置好密码」后继续。
5. ${
    binaryMode.value === "same-origin"
      ? "推荐直接运行 `pnpm run upgrade -- --skip-git` 一键完成远程迁移、4 平台预编译二进制拉取校验、全量测试与发布；若手动执行，从 https://github.com/yfladgit/QuietPulse/releases/latest/download/ 下载 Linux（及按需 FreeBSD）二进制与 SHA256SUMS.txt 放入 worker/public/releases/ 并按文件名校验 SHA-256（部分文件校验加 --ignore-missing，全程无需装 Go）。"
      : binaryMode.value === "edge-proxy"
        ? "核对 worker/wrangler.jsonc 的 vars 中已写入 AGENT_RELEASE_EDGE_PROXY=\"true\"（无需下载本地二进制，Worker 边缘自动缓存对应版本 Release）。"
        : "核对 worker/wrangler.jsonc 的 vars 中已正确写入 AGENT_RELEASE_BASE_URL=\"https://github.com/yfladgit/QuietPulse/releases/latest/download\"。"
  }
6. 依次运行 pnpm run build:web、pnpm run typecheck、pnpm test（确保所有测试通过），然后执行 pnpm run deploy 完成上线，最后可运行 pnpm run smoke 自动验收。

### 阶段 4：线上 6 项实测验收与交付清单
用 curl 对我的生产域名逐一验证并汇报结果：
1. GET / 返回 HTTP 200 且响应头含 X-Frame-Options: DENY 与 script-src 'self' CSP
2. GET /api/v1/auth/check 返回 password_configured: true 且 default_dev_password: false
3. 未登录 GET /api/v1/overview 返回 HTTP 401（零 D1 读）
4. HEAD /install-agent.sh 返回 HTTP 200 且含 Cache-Control: no-store
5. ${
    binaryMode.value === "same-origin" || binaryMode.value === "edge-proxy"
      ? "GET /releases/SHA256SUMS.txt 返回 HTTP 200 且包含 4 平台（Linux/FreeBSD × amd64/arm64）64 位哈希"
      : "GET /install-agent.sh 中 RELEASE_BASE 指向官方 GitHub Release"
  }
6. GET /theme-init.js 返回 HTTP 200，且未登录 GET /api/v1/system/update-check 返回 HTTP 401

全部通过后，请输出一份简洁的《QuietPulse 生产交付卡片》，包含：我的面板访问地址、下一步在面板「设置 → 通知」配置告警通道 /「设置 → 系统」绑定 Passkey，以及点击「+ 添加节点 → 一键接入命令」接入首台 Linux / OpenWrt / FreeBSD 主机的 3 步指引。`;
});

function resetDefaults() {
  domain.value = "";
  d1Region.value = "apac";
  alertPref.value = "panel-later";
  binaryMode.value = "same-origin";
}

async function copyPrompt() {
  const text = generatedPrompt.value;
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;opacity:0;pointer-events:none;";
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch {
      ok = false;
    }
  }
  copied.value = ok;
  window.setTimeout(() => {
    copied.value = false;
  }, 2400);
}
</script>

<template>
  <div class="qp-ai-builder">
    <fieldset class="qp-ai-fieldset">
      <legend class="qp-ai-legend">自定义部署参数（全部可选，留空项 AI 会自动询问你）</legend>

      <div class="qp-ai-form-grid">
        <div class="qp-ai-field">
          <label for="ai-domain">监控面板自定义域名（可选）</label>
          <span id="ai-domain-hint" class="qp-ai-hint">需已托管在你的 Cloudflare DNS 下，留空则由 AI 询问</span>
          <input
            id="ai-domain"
            v-model="domain"
            type="text"
            placeholder="例如：pulse.yourdomain.com"
            aria-describedby="ai-domain-hint"
            autocomplete="off"
          />
        </div>

        <div class="qp-ai-field">
          <label for="ai-region">Cloudflare D1 数据库区域</label>
          <span id="ai-region-hint" class="qp-ai-hint">建议选择离你常驻地区或主要机群最近的区域</span>
          <select id="ai-region" v-model="d1Region" aria-describedby="ai-region-hint">
            <option value="apac">apac — 亚太（推荐）</option>
            <option value="wnam">wnam — 北美西部</option>
            <option value="enam">enam — 北美东部</option>
            <option value="weur">weur — 西欧</option>
            <option value="eeur">eeur — 东欧</option>
          </select>
        </div>

        <div class="qp-ai-field">
          <label for="ai-alert">告警推送通道偏好</label>
          <span id="ai-alert-hint" class="qp-ai-hint">8 大通知通道上线后均可在面板 AES-256-GCM 加密填写</span>
          <select id="ai-alert" v-model="alertPref" aria-describedby="ai-alert-hint">
            <option value="panel-later">先上线，稍后在面板里配置（推荐）</option>
            <option value="cf_email">Cloudflare 免费原生邮件 (cf_email)</option>
            <option value="im-only">仅用 IM / Webhook 通道（关闭邮件）</option>
            <option value="resend">Resend 邮件 API</option>
          </select>
        </div>

        <div class="qp-ai-field">
          <label for="ai-bin">Agent 二进制托管方式</label>
          <span id="ai-bin-hint" class="qp-ai-hint">三种方式均无需在本机安装 Go 工具链</span>
          <select id="ai-bin" v-model="binaryMode" aria-describedby="ai-bin-hint">
            <option value="same-origin">同源静态托管：拉官方 Release 校验打包（推荐）</option>
            <option value="edge-proxy">边缘缓存代理：免 21MB 上传、同源按需缓存</option>
            <option value="github-release">直连 GitHub Release（海外 VPS 免下载）</option>
          </select>
        </div>
      </div>
    </fieldset>

    <div class="qp-ai-code-card">
      <div class="qp-ai-code-head">
        <div class="qp-ai-code-meta">
          <span class="qp-ai-code-title">专属部署提示词（实时同步）</span>
          <span class="qp-ai-status" role="status" aria-live="polite">
            {{ copied ? "✓ 已复制到剪贴板，直接发给 AI Agent 即可" : "支持 Antigravity · Claude Code · Cursor · Codex · Gemini CLI" }}
          </span>
        </div>
        <div class="qp-ai-code-actions">
          <button type="button" class="qp-btn qp-btn-sm" @click="resetDefaults">
            重置默认
          </button>
          <button type="button" class="qp-btn qp-btn-primary qp-btn-sm" @click="copyPrompt">
            {{ copied ? "✓ 已复制提示词" : "一键复制提示词" }}
          </button>
        </div>
      </div>
      <pre class="qp-ai-pre">{{ generatedPrompt }}</pre>
    </div>
  </div>
</template>
